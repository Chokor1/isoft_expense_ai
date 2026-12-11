"""What the AI costs: one Expense AI Usage row per call to the AI service.

Rows are kept in memory and written just before the next commit, so a reading
that fails and is rolled back still leaves its usage (the tokens were spent).
The cost is worked out with the prices below at the time of the call, so a
later price change does not rewrite history.
"""
import frappe
from frappe.utils import cint, flt

DOCTYPE = "Expense AI Usage"

#: US$ per million tokens (input, output). Model names are matched by prefix.
PRICES = {
    "gpt-5.6-terra": (2.0, 12.0), "gpt-5.6-luna": (0.2, 1.2), "gpt-5.6-sol": (5.0, 30.0),
    "claude-opus-5-5": (5.0, 25.0), "claude-sonnet-5-5": (3.0, 15.0), "claude-haiku-5-5": (1.0, 5.0),
}

PURPOSES = ("Reading", "Second reading", "Account choice", "Connection test", "Other")


def price(model):
    for key, value in PRICES.items():
        if (model or "").startswith(key):
            return value
    return None


def cost(model, tokens_in, tokens_out):
    """US$, or None when the model's price is not known."""
    p = price(model)
    return round((cint(tokens_in) * p[0] + cint(tokens_out) * p[1]) / 1e6, 6) if p else None


def record(meta, provider=None, purpose=None, document=None, company=None):
    """Remember one call; it is written at the next commit."""
    if not meta:
        return
    pending = getattr(frappe.local, "expense_ai_usage", None)
    if pending is None:
        pending = frappe.local.expense_ai_usage = []
    pending.append({
        "purpose": purpose if purpose in PURPOSES else "Other",
        "document": document, "company": company, "provider": provider,
        "model": meta.get("model"), "input_tokens": cint(meta.get("input_tokens")),
        "output_tokens": cint(meta.get("output_tokens")), "user": frappe.session.user,
    })
    hooks = frappe.local.before_commit
    if not any(h[0] is flush for h in hooks):
        hooks.append([flush, None, None])


def flush():
    pending = getattr(frappe.local, "expense_ai_usage", None)
    if not pending:
        return
    frappe.local.expense_ai_usage = []
    for row in pending:
        try:
            c = cost(row["model"], row["input_tokens"], row["output_tokens"])
            frappe.get_doc(dict(row, doctype=DOCTYPE, cost=flt(c), price_known=0 if c is None else 1)) \
                .insert(ignore_permissions=True, ignore_links=True)
        except Exception:
            # Never let the cost log stop a reading or a save.
            frappe.log_error(frappe.get_traceback(), "Expense AI: usage not logged")
