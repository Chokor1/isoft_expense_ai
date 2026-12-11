"""Call 2: choose an account for lines that rules and history could not place.

Text only (no PDF), so it is cheap. The model may only answer with an account
from Expense AI Settings: the schema makes the account an enum of those keys,
so a made-up account cannot come back.
"""

import json

import frappe

from isoft_expense_ai.ai.llm import call_json

SYSTEM = """You are the bookkeeper's assistant for {company}, a company in Angola that uses the Angolan chart of accounts (PGC).
For each expense line, choose the one account it should be booked to, from the list below only.
Use the supplier's past entries as the strongest evidence of how this company books things; the line text decides when the supplier's entries go to several accounts.
Confidence: high when the line clearly belongs to the account and matches past practice; medium when two accounts are plausible; low when you are guessing.
The reason is one short sentence a bookkeeper can check.

Accounts (key: name - when to use it):
{accounts}"""


def account_key(row):
    return (row.account_number or row.account).strip()


def classify(settings, doc, lines, examples):
    """Set account, confidence and reason on ``lines``. Return (meta, warnings)."""
    accounts = [a for a in settings.accounts if a.company == doc.company]
    if not accounts:
        return None, ["No allowed expense accounts are set in Expense AI Settings for %s, "
                      "so %s line(s) were left without an account." % (doc.company, len(lines))]
    by_key = {}
    for a in accounts:
        by_key.setdefault(account_key(a), a)
    listing = "\n".join(
        "%s: %s - %s" % (key, a.account_name, (a.use_for or "").strip().replace("\n", " ") or "no note")
        for key, a in by_key.items())

    system = [{
        "type": "text",
        "text": SYSTEM.format(company=doc.company, accounts=listing),
        # The account list is the same for every invoice: cache it.
        "cache_control": {"type": "ephemeral"},
    }]

    name_to_key = {a.account: k for k, a in by_key.items()}
    payload = {
        "supplier": doc.supplier or doc.supplier_name_read,
        "document_type": doc.doc_type,
        "supplier_past_entries": [
            {"date": str(e.posting_date), "description": (e.description or "")[:160],
             "account": name_to_key.get(e.account, e.account)}
            for e in examples
        ],
        "lines": [{"line": l.idx, "description": l.description, "net_amount": l.net_amount} for l in lines],
    }
    schema = {
        "type": "object",
        "additionalProperties": False,
        "required": ["lines"],
        "properties": {"lines": {"type": "array", "items": {
            "type": "object",
            "additionalProperties": False,
            "required": ["line", "account", "confidence", "reason"],
            "properties": {
                "line": {"type": "integer"},
                "account": {"type": "string", "enum": sorted(by_key)},
                "confidence": {"type": "string", "enum": ["high", "medium", "low"]},
                "reason": {"type": "string"},
            },
        }}},
    }
    content = [{"type": "text", "text": "Choose the account for each line.\n" + json.dumps(payload, ensure_ascii=False, default=str)}]
    # Choosing among listed accounts from text is easy: the cheaper model is enough.
    settings = frappe._dict(settings, openai_model=settings.openai_classify_model or settings.openai_model)
    data, meta = call_json(settings, system, content, schema, max_tokens=8000,
                           usage={"purpose": "Account choice", "document": doc.name, "company": doc.company})

    warnings = []
    answers = {int(a.get("line") or 0): a for a in data.get("lines") or []}
    for line in lines:
        answer = answers.get(line.idx)
        row = by_key.get((answer or {}).get("account") or "")
        if not row:
            warnings.append("No account was suggested for line %s." % line.idx)
            continue
        line.account = line.suggested_account = row.account
        line.account_source = "AI"
        line.confidence = answer.get("confidence") or "low"
        line.reason = (answer.get("reason") or "")[:500]
    return meta, warnings
