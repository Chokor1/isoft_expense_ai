"""Start the Expense AI Usage log with what the documents already record: one
estimated row per document that was read (its token totals at its reading model's
price). Documents deleted before the log existed cannot be counted."""
import frappe
from frappe.utils import cint

from isoft_expense_ai.ai import usage


def execute():
    frappe.reload_doc("isoft_expense_ai", "doctype", "expense_ai_usage")
    done = set(frappe.get_all("Expense AI Usage", filters={"estimated": 1}, pluck="document"))
    for d in frappe.get_all("Expense Document", filters={"input_tokens": (">", 0)},
                            fields=["name", "company", "owner", "creation", "model", "input_tokens", "output_tokens",
                                    "ai_calls"]):
        if d.name in done or frappe.db.exists("Expense AI Usage", {"document": d.name}):
            continue
        c = usage.cost(d.model, d.input_tokens, d.output_tokens)
        row = frappe.get_doc({
            "doctype": "Expense AI Usage", "purpose": "Reading", "document": d.name, "company": d.company,
            "user": d.owner, "provider": "anthropic" if (d.model or "").startswith("claude") else "openai",
            "model": d.model, "input_tokens": cint(d.input_tokens), "output_tokens": cint(d.output_tokens),
            "cost": c or 0, "price_known": 0 if c is None else 1, "estimated": 1,
        })
        row.set_new_name()
        row.creation = row.modified = d.creation
        row.owner = row.modified_by = d.owner
        row.db_insert()
