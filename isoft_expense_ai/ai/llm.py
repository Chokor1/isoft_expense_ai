"""One structured call to the AI provider chosen in Expense AI Settings.

Callers speak one format (Anthropic-style content blocks: text / document /
image) and get back (data, meta). OpenAI requests are translated to the
Responses API here.

The bench runs Python 3.8, which caps the SDKs (anthropic 0.72.0, openai
2.2.0). Newer request fields go through ``extra_body`` and responses are read
as raw JSON, so output types an old SDK does not know cannot break parsing.

Each optional feature is probed once per process: if the API rejects it, the
call is repeated without it and the feature stays off for this worker.
"""

import json
import re

import frappe

from isoft_expense_ai.ai import usage as usage_log
from isoft_expense_ai.ai.settings import get_api_key

FALLBACK_BETA = "server-side-fallback-2026-07-01"

_FEATURES = {"structured": None, "effort": None, "fallbacks": None}


class AIError(Exception):
    """A failure the user should see in plain words on the Expense Document."""


def _key(provider):
    try:
        return get_api_key(provider)
    except frappe.ValidationError as e:
        frappe.clear_messages()
        raise AIError(str(e))


def _client():
    try:
        import anthropic
    except ImportError:
        raise AIError(
            "The Anthropic SDK is not installed on this bench. Install it with "
            "./env/bin/pip install 'anthropic>=0.40,<0.73' and run bench restart.")
    return anthropic, anthropic.Anthropic(api_key=_key("anthropic"), timeout=180, max_retries=2)


def call_json(settings, system_blocks, content, schema, max_tokens=8000, usage=None):
    """Send one user turn and return (data, meta).

    ``content`` is a list of content blocks (document / image / text).
    ``schema`` is the JSON schema the reply must follow. ``meta`` carries the
    model that answered and the token usage, for the cost columns.
    ``usage`` (purpose, document, company) goes to the Expense AI Usage log,
    which records every answered call, also when the answer is then refused.
    """
    log = dict(usage or {}, provider=settings.provider)
    if settings.provider == "openai":
        return _call_openai(settings, system_blocks, content, schema, max_tokens, log)
    return _call_anthropic(settings, system_blocks, content, schema, max_tokens, log)


def _call_anthropic(settings, system_blocks, content, schema, max_tokens, log):
    anthropic, client = _client()
    model = settings.model or "claude-opus-5-5"

    def attempt(use):
        body = {}
        headers = {}
        output_config = {}
        if use["structured"]:
            output_config["format"] = {"type": "json_schema", "schema": schema}
        if use["effort"] and settings.effort:
            output_config["effort"] = settings.effort
        if output_config:
            body["output_config"] = output_config
        if use["fallbacks"]:
            body["fallbacks"] = "default"
            headers["anthropic-beta"] = FALLBACK_BETA

        sys = list(system_blocks)
        if not use["structured"]:
            sys.append({"type": "text", "text":
                        "Reply with one JSON object only, no prose, following this JSON schema:\n"
                        + json.dumps(schema)})
        raw = client.messages.with_raw_response.create(
            model=model,
            max_tokens=max_tokens,
            system=sys,
            messages=[{"role": "user", "content": content}],
            extra_body=body or None,
            extra_headers=headers or None,
        )
        return raw.http_response.json()

    use = {k: (v is not False) for k, v in _FEATURES.items()}
    response = None
    for _ in range(4):
        try:
            response = attempt(use)
            for k, on in use.items():
                if on:
                    _FEATURES[k] = True
            break
        except anthropic.BadRequestError as e:
            message = str(e).lower()
            dropped = False
            # Most specific first, so an unrelated 400 (a bad image, say) is
            # never mistaken for an unsupported feature.
            for feature, words in (("fallbacks", ("fallback", "anthropic-beta")),
                                   ("effort", ("effort",)),
                                   ("structured", ("json_schema", "output_config.format",
                                                   "structured output", "output_config"))):
                if use[feature] and any(w in message for w in words):
                    use[feature] = False
                    _FEATURES[feature] = False
                    dropped = True
                    break
            if not dropped:
                raise AIError("The AI service rejected the request: %s" % _short(e))
        except anthropic.AuthenticationError:
            raise AIError("The Anthropic API key was refused. Check anthropic_api_key in site_config.json.")
        except anthropic.RateLimitError:
            raise AIError("The AI service is busy (rate limit). Try 'Read again' in a minute.")
        except anthropic.APIConnectionError as e:
            raise AIError("Could not reach the AI service: %s" % _short(e))
        except anthropic.APIStatusError as e:
            raise AIError("The AI service returned an error: %s" % _short(e))
    if response is None:
        raise AIError("The AI service rejected the request.")
    usage = response.get("usage") or {}
    meta = {
        "model": response.get("model") or model,
        "input_tokens": int(usage.get("input_tokens") or 0)
        + int(usage.get("cache_read_input_tokens") or 0)
        + int(usage.get("cache_creation_input_tokens") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
    }
    usage_log.record(meta, **log)

    stop = response.get("stop_reason")
    if stop == "refusal":
        raise AIError("The AI declined to read this document. Enter it by hand.")
    if stop == "max_tokens":
        raise AIError("The document was too long for one reading. Split the PDF or enter it by hand.")

    text = "".join(b.get("text", "") for b in response.get("content", []) if b.get("type") == "text")
    return _parse_json(text), meta


# --------------------------------------------------------------------------
# OpenAI (Responses API)
# --------------------------------------------------------------------------

_OPENAI_FEATURES = {"structured": None, "reasoning": None, "store": None}


def _openai_content(content):
    out = []
    for block in content:
        kind = block.get("type")
        if kind == "text":
            out.append({"type": "input_text", "text": block["text"]})
        elif kind == "document":
            src = block["source"]
            out.append({"type": "input_file", "filename": "document.pdf",
                        "file_data": "data:%s;base64,%s" % (src["media_type"], src["data"])})
        elif kind == "image":
            src = block["source"]
            out.append({"type": "input_image", "detail": "high",
                        "image_url": "data:%s;base64,%s" % (src["media_type"], src["data"])})
        else:
            raise AIError("Unsupported content block %s." % kind)
    return out


def _call_openai(settings, system_blocks, content, schema, max_tokens, log):
    try:
        import openai
    except ImportError:
        raise AIError("The OpenAI SDK is not installed on this bench. Install it with "
                      "./env/bin/pip install 'openai>=1.66,<2.3' and run bench restart.")
    client = openai.OpenAI(api_key=_key("openai"), timeout=180, max_retries=2)
    model = (settings.openai_model or "gpt-5.6-luna").strip()
    instructions = "\n\n".join(b.get("text", "") for b in system_blocks)
    user_content = _openai_content(content)

    def attempt(use):
        body = {}
        if use["structured"]:
            body["text"] = {"format": {"type": "json_schema", "name": "expense_ai", "schema": schema, "strict": True}}
        else:
            body["text"] = {"format": {"type": "json_object"}}
        if use["reasoning"] and settings.effort:
            body["reasoning"] = {"effort": settings.effort}
        if use["store"]:
            body["store"] = False  # supplier documents are not kept on OpenAI's side
        text = instructions
        if not use["structured"]:
            text += "\n\nReply with one JSON object only, following this JSON schema:\n" + json.dumps(schema)
        raw = client.responses.with_raw_response.create(
            model=model,
            instructions=text,
            input=[{"role": "user", "content": user_content}],
            max_output_tokens=max_tokens,
            extra_body=body,
        )
        return raw.http_response.json()

    use = {k: (v is not False) for k, v in _OPENAI_FEATURES.items()}
    response = None
    for _ in range(4):
        try:
            response = attempt(use)
            for k, on in use.items():
                if on:
                    _OPENAI_FEATURES[k] = True
            break
        except openai.BadRequestError as e:
            message = str(e).lower()
            dropped = False
            for feature, words in (("reasoning", ("reasoning", "effort")),
                                   ("store", ("'store'", "store parameter")),
                                   ("structured", ("json_schema", "text.format", "response_format", "strict"))):
                if use[feature] and any(w in message for w in words):
                    use[feature] = False
                    _OPENAI_FEATURES[feature] = False
                    dropped = True
                    break
            if not dropped:
                raise AIError("OpenAI rejected the request: %s" % _short(e))
        except openai.AuthenticationError:
            raise AIError("OpenAI refused the API key. Check it in Expense AI Settings.")
        except openai.PermissionDeniedError as e:
            raise AIError("OpenAI refused access: %s" % _short(e))
        except openai.NotFoundError:
            raise AIError("OpenAI does not know the model %s. Change it in Expense AI Settings." % model)
        except openai.RateLimitError as e:
            raise AIError("OpenAI is busy or the account is out of credit: %s" % _short(e))
        except openai.APIConnectionError as e:
            raise AIError("Could not reach OpenAI: %s" % _short(e))
        except openai.APIStatusError as e:
            raise AIError("OpenAI returned an error: %s" % _short(e))
    if response is None:
        raise AIError("OpenAI rejected the request.")
    usage = response.get("usage") or {}
    meta = {
        "model": response.get("model") or model,
        "input_tokens": int(usage.get("input_tokens") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
    }
    usage_log.record(meta, **log)

    if response.get("status") == "incomplete":
        reason = (response.get("incomplete_details") or {}).get("reason")
        if reason == "content_filter":
            raise AIError("The AI declined to read this document. Enter it by hand.")
        raise AIError("The document was too long for one reading. Split the PDF or enter it by hand.")
    if response.get("error"):
        raise AIError("OpenAI could not answer: %s" % _short(response["error"]))

    text = ""
    for item in response.get("output") or []:
        if item.get("type") != "message":
            continue
        for part in item.get("content") or []:
            if part.get("type") == "refusal":
                raise AIError("The AI declined to read this document. Enter it by hand.")
            if part.get("type") == "output_text":
                text += part.get("text") or ""
    return _parse_json(text), meta


def _parse_json(text):
    text = (text or "").strip()
    try:
        return json.loads(text)
    except ValueError:
        pass
    # Without structured output the model may wrap the object in prose or a fence.
    match = re.search(r"\{.*\}", text, re.S)
    if match:
        try:
            return json.loads(match.group(0))
        except ValueError:
            pass
    raise AIError("The AI reply was not valid JSON. Try 'Read again'.")


def _short(e):
    s = str(e)
    return s if len(s) < 300 else s[:300] + "..."
