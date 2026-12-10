"""The same invoice is never booked twice.

duplicate_check() sorts what is already in the books into two kinds:

* block: the invoice is already in a submitted entry (same file, or same
  supplier and invoice number). Approve refuses, and so does submitting the
  linked Journal Entry / Purchase Invoice from its own form (before_submit).
* warn:  something that looks the same but is not proof (a Journal Entry with
  that number in its reference and no supplier on it, a second upload not yet
  booked). The dashboard asks the person to confirm before approving.
"""

import re

import frappe
from frappe import _

from isoft_expense_ai.ai.resolve import file_family, norm_ref


def _link(doctype, name):
    return {"doctype": doctype, "name": name}


def duplicate_check(ed, exclude=None):
    """{"block": [...], "warn": [...]}; each item {message, doctype, name}.
    exclude: the entry being submitted for this document (never its own duplicate)."""
    block, warn = [], []
    exclude = exclude or ed.get("reference_name")

    if ed.file_hash:
        family = file_family(ed)  # other invoices split from the same PDF
        for o in frappe.get_all("Expense Document",
                                filters={"file_hash": ed.file_hash, "name": ("!=", ed.name)},
                                fields=["name", "status", "reference_doctype", "reference_name"]):
            if o.name in family:
                continue
            if o.status == "Submitted" and o.reference_name:
                block.append(dict(_link(o.reference_doctype, o.reference_name),
                                  message=_("This file is already booked in {0} {1} ({2}).")
                                  .format(_(o.reference_doctype), o.reference_name, o.name)))
            elif o.status != "Duplicate":
                warn.append(dict(_link("Expense Document", o.name),
                                 message=_("The same file was also uploaded as {0} ({1}).").format(o.name, _(o.status))))

    ref = norm_ref(ed.invoice_no)
    if ref:
        if ed.supplier:
            for o in frappe.db.sql(
                    """select name, status, reference_doctype, reference_name from `tabExpense Document`
                       where name != %s and company = %s and supplier = %s
                         and replace(upper(invoice_no), ' ', '') = %s""",
                    (ed.name, ed.company, ed.supplier, ref), as_dict=True):
                if o.status == "Submitted" and o.reference_name:
                    block.append(dict(_link(o.reference_doctype, o.reference_name),
                                      message=_("Invoice {0} of {1} is already booked in {2} ({3}).")
                                      .format(ed.invoice_no, ed.supplier, o.reference_name, o.name)))
                elif o.status != "Duplicate" and not any(w["name"] == o.name for w in warn):
                    warn.append(dict(_link("Expense Document", o.name),
                                     message=_("Invoice {0} of this supplier was also uploaded as {1} ({2}).")
                                     .format(ed.invoice_no, o.name, _(o.status))))
            for pi in frappe.db.sql(
                    """select name, docstatus from `tabPurchase Invoice`
                       where company = %s and supplier = %s and docstatus < 2 and name != %s
                         and replace(upper(bill_no), ' ', '') = %s""",
                    (ed.company, ed.supplier, exclude or "", ref), as_dict=True):
                item = dict(_link("Purchase Invoice", pi.name),
                            message=_("Purchase Invoice {0} has this supplier and invoice number.").format(pi.name))
                (block if pi.docstatus == 1 else warn).append(item)

        if len(ref) >= 3:
            # Expenses booked by hand: the invoice number sits in the Journal
            # Entry's reference, sometimes with other text around it.
            candidates = frappe.db.sql(
                """select je.name, je.docstatus, replace(upper(je.cheque_no), ' ', '') ref,
                          (select group_concat(distinct a.party separator '\n') from `tabJournal Entry Account` a
                            where a.parent = je.name and a.party_type = 'Supplier') parties
                   from `tabJournal Entry` je
                   where je.company = %s and je.docstatus < 2 and je.name != %s
                     and replace(upper(je.cheque_no), ' ', '') like %s
                   order by je.posting_date desc limit 30""",
                (ed.company, exclude or "", "%" + ref.replace("%", "") + "%"), as_dict=True)
            pattern = re.compile(r"(^|[^0-9A-Z])" + re.escape(ref) + r"($|[^0-9A-Z])")
            for c in candidates:
                if not pattern.search(c.ref or ""):
                    continue
                parties = (c.parties or "").split("\n") if c.parties else []
                if ed.supplier and parties and ed.supplier not in parties:
                    continue  # another supplier's invoice with the same number
                state = _("submitted") if c.docstatus == 1 else _("draft")
                item = dict(_link("Journal Entry", c.name),
                            message=_("Journal Entry {0} ({1}) has invoice number {2} in its reference.")
                            .format(c.name, state, ed.invoice_no))
                if c.docstatus == 1 and ed.supplier and ed.supplier in parties:
                    block.append(item)
                elif len(ref) >= 5 or (ed.supplier and ed.supplier in parties):
                    warn.append(item)
    return {"block": block, "warn": warn[:6]}


def before_submit(doc, method=None):
    """Submitting a draft made from an Expense Document, from any screen."""
    if doc.doctype not in ("Journal Entry", "Purchase Invoice"):
        return
    name = frappe.db.get_value("Expense Document",
                               {"reference_doctype": doc.doctype, "reference_name": doc.name}, "name")
    if not name:
        return
    ed = frappe.get_doc("Expense Document", name)
    found = duplicate_check(ed, exclude=doc.name)["block"]
    if found:
        frappe.throw("<br>".join(frappe.utils.escape_html(b["message"]) for b in found),
                     title=_("Already booked"))
