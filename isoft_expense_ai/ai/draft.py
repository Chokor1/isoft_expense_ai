"""Build the draft Purchase Invoice or Journal Entry from a reviewed Expense Document.

Always a draft (docstatus 0): a person submits it through the normal form and
permissions. Amounts are copied from the document; IVA and withholding are
"Actual" tax rows so the draft matches the paper to the cent.
"""

import frappe
from frappe import _
from frappe.utils import flt, nowdate

from isoft_expense_ai.ai.resolve import needs_rate, norm_text, supplier_history
from isoft_expense_ai.ai.settings import get_settings


def create_draft(doc, force=False):
    settings = get_settings()
    _check_ready(doc, settings, force)
    if settings.target_document == "Journal Entry":
        target = _journal_entry(doc, settings)
    else:
        target = _purchase_invoice(doc, settings)
    _attach_file(doc, target)
    _remember_rules(doc)
    doc.db_set({"reference_doctype": target.doctype, "reference_name": target.name, "status": "Draft Created"})
    return target


def _check_ready(doc, settings, force):
    if doc.reference_name:
        frappe.throw(_("A draft already exists: {0}").format(doc.reference_name))
    if doc.status in ("Queued", "Reading"):
        frappe.throw(_("The document is still being read."))
    if doc.status == "Duplicate" and not force:
        frappe.throw(_("This looks like a duplicate. Check the warnings, or use 'Create anyway'."))
    if doc.doc_type == "NC":
        frappe.throw(_("Credit notes are booked by hand as a return against the original invoice."))
    missing = [str(l.idx) for l in doc.lines if not l.account]
    if missing:
        frappe.throw(_("Choose an account for line(s) {0}.").format(", ".join(missing)))
    if not doc.lines:
        frappe.throw(_("There are no lines."))
    if settings.target_document != "Journal Entry" and not doc.supplier:
        frappe.throw(_("Choose the supplier (or create it) before creating the Purchase Invoice."))
    if flt(doc.iva_total) and doc.is_valid_tax_invoice and not settings.iva_account:
        frappe.throw(_("Set the deductible IVA account in Expense AI Settings."))
    if flt(doc.withholding_total) and not settings.withholding_account:
        frappe.throw(_("Set the supplier withholding account in Expense AI Settings."))


def _posting_date(doc, settings):
    if doc.get("posting_date"):
        return doc.posting_date
    if settings.posting_date_from == "Invoice date" and doc.invoice_date:
        return doc.invoice_date
    return nowdate()


def _line_amounts(doc, settings):
    """(rows, deductible IVA): each line's amount to book, adding up to the
    document's net total plus the IVA that stays in the cost, and the IVA left
    for the IVA account.

    IVA stays in the cost when the document is not a valid tax invoice, and on
    lines booked to an account marked "IVA never deductible" (Copa: meals and
    drinks). Line IVA is used only when the lines' IVA adds up to the IVA total;
    a receipt whose IVA table is cut off has no usable line IVA, so the total IVA
    is spread over the lines in proportion to their net amounts.
    """
    lines = list(doc.lines)
    total_net = sum(flt(l.net_amount) for l in lines) or 1.0
    iva_total = flt(doc.iva_total)
    no_iva = {a.account for a in settings.accounts if a.get("iva_not_deductible")}
    keep = [bool(iva_total) and (not doc.is_valid_tax_invoice or l.account in no_iva) for l in lines]
    line_iva = sum(flt(l.iva_amount) for l in lines)
    per_line = abs(line_iva - iva_total) <= max(1.0, iva_total * 0.005)
    out, kept = [], 0.0
    for l, k in zip(lines, keep):
        amount = flt(l.net_amount)
        if k:
            share = flt(l.iva_amount) if per_line else iva_total * flt(l.net_amount) / total_net
            amount += share
            kept += share
        out.append((l, flt(amount, 2)))
    if lines and all(keep):
        kept = iva_total
    kept = flt(kept, 2)
    # Keep the cents rounding loses: the lines must carry exactly the printed total.
    if out:
        target = (flt(doc.net_total) or total_net) + kept
        diff = flt(target - sum(a for _, a in out), 2)
        if diff and abs(diff) < 1:
            l, a = out[-1]
            out[-1] = (l, flt(a + diff, 2))
    return out, flt(iva_total - kept, 2)


def _unit_uom():
    """A whole-number unit that exists on this site (UOM is required on PI lines)."""
    for name in ("Nos", "Unit", "Unidade", "Un", "UN"):
        if frappe.db.exists("UOM", name):
            return name
    return frappe.db.get_value("UOM", {"must_be_whole_number": 1}, "name") or frappe.db.get_value("UOM", {}, "name")


def _remark(doc):
    text = ", ".join(x for x in (doc.supplier_name_read or doc.supplier, doc.invoice_no) if x)
    return "%s (%s)" % (text, doc.name) if text else doc.name


def _purchase_invoice(doc, settings):
    pi = frappe.new_doc("Purchase Invoice")
    pi.company = doc.company
    pi.supplier = doc.supplier
    pi.bill_no = doc.invoice_no
    pi.bill_date = doc.invoice_date
    pi.set_posting_time = 1
    pi.posting_date = _posting_date(doc, settings)
    pi.due_date = pi.posting_date
    pi.currency = doc.currency
    rate, _note = _rate(doc, pi.posting_date)
    if rate != 1.0:
        pi.conversion_rate = rate
    pi.disable_rounded_total = 1
    pi.update_stock = 0
    pi.remarks = _remark(doc)
    uom = _unit_uom()
    rows, deductible_iva = _line_amounts(doc, settings)
    for line, amount in rows:
        pi.append("items", {
            "item_name": (line.description or "Expense")[:140],
            "description": line.description or "Expense",
            "qty": 1,
            "uom": uom,
            "stock_uom": uom,
            "conversion_factor": 1,
            "stock_qty": 1,
            "rate": amount,
            "expense_account": line.account,
            "cost_center": doc.cost_center,
        })
    if deductible_iva:
        pi.append("taxes", {
            "category": "Total", "add_deduct_tax": "Add", "charge_type": "Actual",
            "account_head": settings.iva_account, "description": "IVA",
            "tax_amount": deductible_iva, "cost_center": doc.cost_center,
        })
    if flt(doc.withholding_total):
        pi.append("taxes", {
            "category": "Total", "add_deduct_tax": "Deduct", "charge_type": "Actual",
            "account_head": settings.withholding_account,
            "description": "Retenção na fonte %s%%" % flt(settings.withholding_rate),
            "tax_amount": flt(doc.withholding_total), "cost_center": doc.cost_center,
        })
    if doc.paid_with:
        account = frappe.db.get_value("Mode of Payment Account",
                                      {"parent": doc.paid_with, "company": doc.company}, "default_account")
        if not account:
            frappe.throw(_("Mode of Payment {0} has no account for {1}.").format(doc.paid_with, doc.company))
        pi.is_paid = 1
        pi.mode_of_payment = doc.paid_with
        pi.cash_bank_account = account
    pi.set_missing_values()
    pi.calculate_taxes_and_totals()
    if pi.is_paid:
        pi.paid_amount = pi.grand_total
        pi.base_paid_amount = flt(pi.grand_total * flt(pi.conversion_rate or 1), 2)
    pi.flags.expense_document = doc.name
    pi.insert()
    return pi


def _rate(doc, posting_date):
    """1 for documents in the company currency, else the rate the accountant confirmed."""
    company_currency = frappe.get_cached_value("Company", doc.company, "default_currency")
    if not doc.currency or doc.currency == company_currency:
        return 1.0, None
    if needs_rate(doc):
        frappe.throw(_("Confirm the {0} exchange rate first.").format(doc.currency), title=_("Exchange rate"))
    rate = flt(doc.exchange_rate)
    note = "%s %s converted at %s %s per %s (rate confirmed by the accountant)" % (
        doc.currency, frappe.format_value(flt(doc.grand_total), {"fieldtype": "Float", "precision": 2}),
        frappe.format_value(rate, {"fieldtype": "Float", "precision": 4}), company_currency, doc.currency)
    return rate, note


def _journal_entry(doc, settings, insert=True):
    """The Journal Entry for the document; insert=False builds it in memory
    only (the dashboard preview), with no side effects on the document."""
    je = frappe.new_doc("Journal Entry")
    je.company = doc.company
    je.posting_date = _posting_date(doc, settings)
    je.cheque_no = doc.invoice_no or doc.name
    je.cheque_date = doc.invoice_date or je.posting_date
    je.user_remark = _remark(doc)
    rate, rate_note = _rate(doc, je.posting_date)
    if rate_note:
        je.user_remark += "\n" + rate_note
    total = 0.0
    # One debit row per account (lines on the same account are added up), as
    # the accountants book by hand; the row remark lists what it covers.
    rows = {}
    amounts, deductible_iva = _line_amounts(doc, settings)
    for line, amount in amounts:
        amount = flt(amount * rate, 2)
        row = rows.get(line.account)
        if not row:
            row = rows[line.account] = je.append("accounts", {
                "account": line.account, "debit_in_account_currency": 0.0,
                "cost_center": doc.cost_center, "user_remark": ""})
        row.debit_in_account_currency = flt(row.debit_in_account_currency + amount, 2)
        row.user_remark = "; ".join(x for x in (row.user_remark, line.description) if x)[:500]
        total += amount
    if deductible_iva:
        iva = flt(deductible_iva * rate, 2)
        je.append("accounts", {"account": settings.iva_account, "debit_in_account_currency": iva})
        total += iva
    if flt(doc.withholding_total):
        withholding = flt(flt(doc.withholding_total) * rate, 2)
        je.append("accounts", {"account": settings.withholding_account,
                               "credit_in_account_currency": withholding})
        total -= withholding
    if doc.paid_with:
        je.voucher_type = "Cash Entry"
        account = frappe.db.get_value("Mode of Payment Account",
                                      {"parent": doc.paid_with, "company": doc.company}, "default_account")
        if not account:
            frappe.throw(_("Mode of Payment {0} has no account for {1}.").format(doc.paid_with, doc.company))
        je.append("accounts", {"account": account, "credit_in_account_currency": flt(total, 2)})
    else:
        if not doc.supplier:
            frappe.throw(_("Choose the supplier, or set 'Paid with' for an expense paid on the spot."))
        from erpnext.accounts.party import get_party_account
        payable = get_party_account("Supplier", doc.supplier, doc.company)
        if not payable:
            frappe.throw(_("Supplier {0} has no payable account for {1}. Set it on the supplier (Accounting) "
                           "or set 'Paid with'.").format(doc.supplier, doc.company))
        je.append("accounts", {"account": payable,
                               "party_type": "Supplier", "party": doc.supplier,
                               "credit_in_account_currency": flt(total, 2)})
    je.flags.expense_document = doc.name
    if insert:
        je.insert()
    return je


def preview(doc):
    """What Approve will book, without saving anything: {rows, debit, credit, problem}."""
    settings = get_settings()
    out = {"target": settings.target_document, "rows": [], "debit": 0.0, "credit": 0.0, "problem": None}
    if settings.target_document != "Journal Entry":
        return out
    if needs_rate(doc):
        out["problem"] = _("The invoice is in {0}: confirm the exchange rate to see the entry.").format(doc.currency)
        out["needs_rate"] = 1
        return out
    try:
        je = _journal_entry(doc, settings, insert=False)
    except frappe.ValidationError as e:
        frappe.clear_messages()
        out["problem"] = frappe.utils.strip_html(str(e))
        return out
    for row in je.accounts:
        out["rows"].append({"account": row.account, "party": row.get("party"),
                            "debit": flt(row.debit_in_account_currency), "credit": flt(row.credit_in_account_currency),
                            "remark": row.get("user_remark") or ""})
        out["debit"] += flt(row.debit_in_account_currency)
        out["credit"] += flt(row.credit_in_account_currency)
    out["posting_date"] = str(je.posting_date)
    out["reference"] = je.cheque_no
    if any(not r["account"] for r in out["rows"]):
        out["problem"] = _("Choose an account for every line.")
    return out


def manual_entry(doc):
    """A draft Journal Entry for the accountant to finish by hand in the form.

    Filled with everything that is known (lines, IVA, supplier); rows still
    missing an account are left blank, so it is saved without validation and
    the form validates it on the next save, as any entry typed by hand.
    """
    settings = get_settings()
    try:
        je = _journal_entry(doc, settings, insert=False)
    except frappe.ValidationError:
        frappe.clear_messages()
        je = frappe.new_doc("Journal Entry")
        je.company = doc.company
        je.posting_date = _posting_date(doc, settings)
        je.cheque_no = doc.invoice_no or doc.name
        je.cheque_date = doc.invoice_date or je.posting_date
        je.user_remark = _remark(doc)
        for line in doc.lines:
            je.append("accounts", {"account": line.account, "debit_in_account_currency": flt(line.net_amount),
                                   "cost_center": doc.cost_center, "user_remark": line.description})
        if not doc.lines and flt(doc.net_total):
            je.append("accounts", {"debit_in_account_currency": flt(doc.net_total), "cost_center": doc.cost_center})
        if doc.is_valid_tax_invoice and flt(doc.iva_total) and settings.iva_account:
            je.append("accounts", {"account": settings.iva_account, "debit_in_account_currency": flt(doc.iva_total)})
        je.append("accounts", {"party_type": "Supplier" if doc.supplier else None, "party": doc.supplier,
                               "credit_in_account_currency": flt(doc.grand_total) - flt(doc.withholding_total)})
    je.flags.ignore_mandatory = True
    je.flags.ignore_validate = True
    je.flags.ignore_links = True
    je.insert()
    _attach_file(doc, je)
    doc.db_set({"reference_doctype": je.doctype, "reference_name": je.name, "status": "Manual", "is_manual": 1})
    return je


def _note_on_document(doc, message):
    warnings = doc.warnings or ""
    if message not in warnings:
        doc.db_set("warnings", (warnings + "\n" if warnings else "") + "• " + message, update_modified=False)


def _attach_file(doc, target):
    """Attach the original PDF to the draft (a second File row pointing at the same file)."""
    if not doc.file:
        return
    src = frappe.db.get_value("File", {"file_url": doc.file}, ["file_name", "is_private"], as_dict=True)
    if not src:
        return
    frappe.get_doc({
        "doctype": "File", "file_url": doc.file, "file_name": src.file_name, "is_private": src.is_private,
        "attached_to_doctype": target.doctype, "attached_to_name": target.name,
    }).insert(ignore_permissions=True)


STOPWORDS = {"para", "com", "sem", "de", "do", "da", "dos", "das", "and", "the", "servico", "servicos",
              "compra", "material", "unid", "unidade", "pcs"}


def _keyword(description):
    """The first meaningful word of a line, to keep a remembered rule to that kind of item."""
    for word in norm_text(description).split():
        word = word.strip(".,;:()-/")
        if len(word) >= 4 and word.isalpha() and word not in STOPWORDS:
            return word
    return None


def _remember_rules(doc):
    """Save ticked lines as rules.

    A supplier that sells one kind of thing gets a supplier-only rule. One whose
    lines go to different accounts (a hardware store: lamps vs drill bits), on
    this document or in its history, gets a rule limited to the line's first
    meaningful word, or every line of that supplier would follow it.
    """
    accounts_here = {l.account for l in doc.lines if l.account}
    history_accounts = len(supplier_history(doc.company, doc.supplier, 18)[0]) if doc.supplier else 0
    mixed = len(accounts_here) > 1 or history_accounts > 1
    for line in doc.lines:
        if not (line.remember and doc.supplier and line.account):
            continue
        keyword = _keyword(line.description) if mixed else None
        if mixed and not keyword:
            continue
        exists = frappe.db.exists("Expense Account Rule", {
            "company": doc.company, "supplier": doc.supplier, "account": line.account,
            "keyword": keyword if keyword else ["is", "not set"]})
        if exists:
            continue
        frappe.get_doc({
            "doctype": "Expense Account Rule", "company": doc.company, "supplier": doc.supplier,
            "keyword": keyword, "account": line.account, "subject_to_withholding": line.withholding,
            "source_document": doc.name, "enabled": 1,
        }).insert(ignore_permissions=True)
