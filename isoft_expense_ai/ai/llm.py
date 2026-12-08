"""One structured call to Claude, on the bench's pinned SDK.

The bench runs Python 3.8, which caps the anthropic SDK at 0.72.0. Newer
request fields (structured output format, effort, refusal fallbacks) go through
``extra_body`` / ``extra_headers``, and the response is read as raw JSON so
block types the old SDK does not know cannot break parsing.

Each optional feature is probed once per process: if the API rejects it, the
call is repeated without it and the feature stays off for this worker.
"""

import json
import re

import frappe

from isoft_expense_ai.ai.settings import get_api_key

FALLBACK_BETA = "server-side-fallback-2026-07-01"

_FEATURES = {"structured": None, "effort": None, "fallbacks": None}


class AIError(Exception):
    """A failure the user should see in plain words on the Expense Document."""


def _client():
    try:
        import anthropic
    except ImportError:
        raise AIError(
            "The Anthropic SDK is not installed on this bench. Install it with "
            "./env/bin/pip install 'anthropic>=0.40,<0.73' and run bench restart.")
    return anthropic, anthropic.Anthropic(api_key=get_api_key("anthropic"), timeout=180, max_retries=2)


def call_json(settings, system_blocks, content, schema, max_tokens=8000):
    """Send one user turn and return (data, meta).

    ``content`` is a list of content blocks (document / image / text).
    ``schema`` is the JSON schema the reply must follow. ``meta`` carries the
    model that answered and the token usage, for the cost columns.
    """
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

    stop = response.get("stop_reason")
    if stop == "refusal":
        raise AIError("The AI declined to read this document. Enter it by hand.")
    if stop == "max_tokens":
        raise AIError("The document was too long for one reading. Split the PDF or enter it by hand.")

    text = "".join(b.get("text", "") for b in response.get("content", []) if b.get("type") == "text")
    data = _parse_json(text)
    usage = response.get("usage") or {}
    meta = {
        "model": response.get("model") or model,
        "input_tokens": int(usage.get("input_tokens") or 0)
        + int(usage.get("cache_read_input_tokens") or 0)
        + int(usage.get("cache_creation_input_tokens") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
    }
    return data, meta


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
