"""Hooks on the draft: record what was finally submitted, free the document on cancel/delete.

lines_kept / lines_total on each Expense Document is the accuracy record: how
many lines were submitted on the account that was suggested.
"""

from collections import Counter

import frappe


def _source(doc):
    if doc.doctype not in ("Purchase Invoice", "Journal Entry"):
        return None
    name = frappe.db.get_value("Expense Document",
                               {"reference_doctype": doc.doctype, "reference_name": doc.name}, "name")
    return frappe.get_doc("Expense Document", name) if name else None


def _final_accounts(doc):
    if doc.doctype == "Purchase Invoice":
        return [i.expense_account for i in doc.items]
    return [a.account for a in doc.accounts
            if a.debit_in_account_currency and frappe.get_cached_value("Account", a.account, "root_type") == "Expense"]


def on_submit(doc, method=None):
    ed = _source(doc)
    if not ed:
        return
    final = Counter(_final_accounts(doc))
    suggested = Counter(l.suggested_account for l in ed.lines if l.suggested_account)
    kept = sum((final & suggested).values())
    ed.db_set({"status": "Submitted", "lines_total": sum(final.values()), "lines_kept": kept})


def on_cancel(doc, method=None):
    ed = _source(doc)
    if ed:
        ed.db_set({"status": "Needs Review", "reference_doctype": None, "reference_name": None,
                   "lines_total": 0, "lines_kept": 0})


def on_trash(doc, method=None):
    ed = _source(doc)
    if ed and doc.docstatus == 0:
        ed.db_set({"status": "Needs Review", "reference_doctype": None, "reference_name": None})
