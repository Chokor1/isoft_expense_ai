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


def _final_amounts(doc):
    """Amount booked per expense account on the submitted document."""
    out = Counter()
    if doc.doctype == "Purchase Invoice":
        for i in doc.items:
            out[i.expense_account] += abs(i.base_net_amount or i.net_amount or 0)
        return out
    for a in doc.accounts:
        if a.debit_in_account_currency and frappe.get_cached_value("Account", a.account, "root_type") == "Expense":
            out[a.account] += a.debit_in_account_currency
    return out


def on_submit(doc, method=None):
    """lines_kept = lines whose suggested account still carries (at least) the line's amount."""
    ed = _source(doc)
    if not ed:
        return
    left = _final_amounts(doc)
    kept = 0
    for line in ed.lines:
        need = abs(line.net_amount or 0) * 0.99
        if line.suggested_account and left[line.suggested_account] >= need:
            left[line.suggested_account] -= need
            kept += 1
    values = {"status": "Submitted", "lines_total": len(ed.lines), "lines_kept": kept}
    if not ed.approved_by:
        # Submitted from the Journal Entry form rather than the dashboard.
        values.update(approved_by=frappe.session.user, approved_on=frappe.utils.now_datetime())
    ed.db_set(values)


def on_cancel(doc, method=None):
    ed = _source(doc)
    if ed:
        ed.db_set({"status": "Needs Review", "reference_doctype": None, "reference_name": None,
                   "lines_total": 0, "lines_kept": 0, "is_manual": 0, "approved_by": None, "approved_on": None})


def on_trash(doc, method=None):
    ed = _source(doc)
    if ed and doc.docstatus == 0:
        ed.db_set({"status": "Needs Review", "reference_doctype": None, "reference_name": None, "is_manual": 0})
