"""Endpoints of the Expense AI page (/app/expense-ai-center).

Every action that changes the books runs under a row lock on the Expense
Document and checks the version the person was looking at, so a double click,
two people, or a stale screen can never book the same invoice twice.
"""

import re
from collections import Counter

import frappe
from frappe import _
from frappe.utils import add_days, cint, flt, getdate, now_datetime, nowdate

from isoft_expense_ai import api
from isoft_expense_ai.ai import draft, guard, i18n, processing, resolve, usage
from isoft_expense_ai.ai.settings import get_settings

DOCTYPE = "Expense Document"
OPEN = ("Queued", "Reading", "Needs Review", "Ready", "Draft Created", "Manual", "Failed", "Duplicate")
VIEWS = {
    "inbox": [["status", "in", OPEN]],
    "ready": [["status", "in", ("Ready", "Draft Created")]],
    "attention": [["status", "in", ("Needs Review", "Failed", "Duplicate")]],
    "manual": [["status", "=", "Manual"]],
    "approved": [["status", "=", "Submitted"]],
    "reported": [["feedback", "=", "Bad"]],
}
FEEDBACK_REASONS = ("Wrong account", "Wrong amount", "Wrong supplier", "Misread number or date",
                    "IVA or withholding", "Missed a duplicate", "Other")
DUPLICATE_NOTES = ("The same file was already uploaded", "Already uploaded as", "Already booked:",
                   "Possible duplicate:")
EDITABLE = ("supplier", "invoice_no", "invoice_date", "posting_date", "doc_type", "is_valid_tax_invoice",
            "paid_with", "cost_center", "net_total", "iva_total", "withholding_on_invoice", "grand_total",
            "currency")
LINE_EDITABLE = ("description", "net_amount", "iva_amount", "account", "withholding", "remember")


# --- helpers ------------------------------------------------------------------

def _lock(name):
    """Row lock until the request ends; the second of two clicks waits here and
    then sees what the first one did."""
    if not frappe.db.sql("select name from `tabExpense Document` where name = %s for update", name):
        frappe.throw(_("Expense Document {0} no longer exists.").format(name), frappe.DoesNotExistError)
    doc = frappe.get_doc(DOCTYPE, name)
    doc.check_permission("write")
    return doc


def _same_version(doc, modified):
    if modified and str(doc.modified) != str(modified):
        frappe.throw(_("{0} was changed since you opened it (by someone else, or the AI finished reading). It has been reloaded: check it and try again.").format(doc.name),
                     title=_("Changed meanwhile"), exc=frappe.TimestampMismatchError)


def _reference(doc):
    if not doc.reference_name or not frappe.db.exists(doc.reference_doctype, doc.reference_name):
        return None
    r = frappe.db.get_value(doc.reference_doctype, doc.reference_name,
                            ["name", "docstatus", "creation", "modified", "owner"], as_dict=True)
    r.doctype = doc.reference_doctype
    # A draft nobody has touched since the AI (or Make manual) saved it can be
    # rebuilt from the document; one edited in its own form belongs to a person.
    r.edited = 1 if (r.docstatus == 0 and r.modified != r.creation) else 0
    return r


def _drop_untouched_draft(doc):
    """Delete the draft made from this document if nobody edited it, so the next
    approval rebuilds it from the current lines. Returns False if it was edited."""
    ref = _reference(doc)
    if not ref:
        if doc.reference_name:  # deleted elsewhere: forget it
            doc.db_set({"reference_doctype": None, "reference_name": None, "is_manual": 0})
        return True
    if ref.docstatus != 0 or ref.edited:
        return False
    frappe.delete_doc(ref.doctype, ref.name, ignore_permissions=True, delete_permanently=True)
    doc.reload()
    return True


def _document_cost(doc):
    """What the AI cost for this document, from the usage log (every reading, also earlier ones)."""
    row = frappe.db.sql("""select count(*), sum(cost), sum(input_tokens + output_tokens) from `tabExpense AI Usage`
                           where document = %s""", doc.name)[0]
    if row[0]:
        return {"usd": round(flt(row[1]), 4), "calls": cint(row[0]), "tokens": cint(row[2])}
    c = usage.cost(doc.model, doc.input_tokens, doc.output_tokens)
    return {"usd": c, "calls": cint(doc.ai_calls), "tokens": cint(doc.input_tokens) + cint(doc.output_tokens)} \
        if c is not None else None


def _warnings(text):
    return [w.lstrip("•").strip() for w in (text or "").split("\n") if w.strip()]


def _require_rate(doc):
    if resolve.needs_rate(doc):
        frappe.throw(_("The invoice is in {0}. Confirm the exchange rate first.").format(doc.currency),
                     title=_("Exchange rate"))


def _require_invoice_no(doc):
    if cint(doc.invoice_no_unclear) or not doc.invoice_no:
        frappe.throw(_("The invoice number was not read clearly. Type it as printed on the document first."),
                     title=_("Invoice number"))


def _rate_info(doc, ref):
    company_currency = frappe.get_cached_value("Company", doc.company, "default_currency")
    if not doc.currency or doc.currency == company_currency:
        return None
    rate = flt(doc.exchange_rate)
    if not rate and not cint(doc.exchange_rate_confirmed):
        rate = resolve.suggested_rate(doc.currency, company_currency)
    return {"currency": doc.currency, "company_currency": company_currency,
            "rate": rate, "confirmed": cint(doc.exchange_rate_confirmed),
            "can_change": 0 if ref and (ref.docstatus or ref.edited) else 1}


def _companies():
    return [c.name for c in frappe.get_list("Company", fields=["name"], order_by="name")]


# --- page data ------------------------------------------------------------------

@frappe.whitelist()
def boot():
    frappe.has_permission(DOCTYPE, "read", throw=True)
    s = get_settings()
    roles = set(frappe.get_roles())
    company = s.company or frappe.defaults.get_user_default("Company")
    companies = _companies()
    if company not in companies:
        company = companies[0] if companies else None
    return {
        "companies": companies,
        "company": company,
        "enabled": s.enabled,
        "target": s.target_document,
        "auto_draft": s.auto_create_draft,
        "auto_submit": s.auto_submit,
        "posting_date_from": s.posting_date_from,
        "model": s.openai_model if s.provider == "openai" else s.model,
        "can_settings": 1 if roles & {"System Manager", "Accounts Manager"} else 0,
        "can_delete_any": 1 if frappe.has_permission(DOCTYPE, "delete") else 0,
        "feedback_reasons": FEEDBACK_REASONS,
        "max_file_mb": s.max_file_mb,
        "user": frappe.session.user,
    }


@frappe.whitelist()
def get_queue(company, view="inbox", search=None, start=0, page_length=60):
    filters = [["company", "=", company]] + VIEWS.get(view, VIEWS["inbox"])
    or_filters = None
    if search:
        like = "%" + search.strip() + "%"
        or_filters = [[f, "like", like] for f in ("name", "title", "supplier", "supplier_name_read",
                                                    "invoice_no", "supplier_nif", "notes")]
    rows = frappe.get_list(
        DOCTYPE, filters=filters, or_filters=or_filters,
        fields=["name", "title", "status", "supplier", "supplier_name_read", "invoice_no", "invoice_date",
                "grand_total", "currency", "creation", "modified", "owner", "reference_doctype",
                "reference_name", "warnings", "error", "feedback", "is_manual", "file", "notes", "approved_on",
                "doc_type"],
        order_by="creation desc", start=cint(start), page_length=cint(page_length))
    for r in rows:
        r.warning_count = len(_warnings(r.pop("warnings")))
        r.has_notes = 1 if r.pop("notes") else 0
        r.kind = "pdf" if (r.file or "").lower().endswith(".pdf") else "image"
        r.pop("file")
    return {"rows": rows, "counts": counts(company)}


@frappe.whitelist()
def counts(company):
    out = {}
    for key, flt_ in VIEWS.items():
        out[key] = len(frappe.get_list(DOCTYPE, filters=[["company", "=", company]] + flt_,
                                       fields=["name"], page_length=1000))
    out["reading"] = len(frappe.get_list(DOCTYPE, filters={"company": company, "status": ("in", ("Queued", "Reading"))},
                                         fields=["name"], page_length=1000))
    return out


@frappe.whitelist()
def get_document(name):
    doc = frappe.get_doc(DOCTYPE, name)
    doc.check_permission("read")
    ref = _reference(doc)
    out = {f: doc.get(f) for f in EDITABLE + (
        "name", "title", "status", "company", "supplier_name_read", "supplier_nif", "withholding_total",
        "error", "file", "model", "input_tokens", "output_tokens", "ai_calls", "lines_total", "lines_kept",
        "notes", "is_manual", "approved_by", "approved_on", "feedback", "feedback_reasons", "feedback_note",
        "feedback_by", "feedback_on", "owner", "creation", "modified", "invoice_no_unclear",
        "source_document", "file_part")}
    out["modified"] = str(doc.modified)
    out["supplier_label"] = frappe.db.get_value("Supplier", doc.supplier, "supplier_name") if doc.supplier else None
    # Duplicate notes saved at reading time are replaced by the live check below.
    out["warnings"] = [w for w in _warnings(doc.warnings) if not w.startswith(DUPLICATE_NOTES)]
    # Stored in English; shown in the reader's language (same order as "warnings").
    out["warnings_text"] = i18n.translate_list(out["warnings"])
    out["error_text"] = i18n.translate(doc.error)
    out["kind"] = "pdf" if (doc.file or "").lower().endswith(".pdf") else "image"
    out["lines"] = [{f: l.get(f) for f in LINE_EDITABLE + ("name", "idx", "qty", "iva_rate", "suggested_account",
                                                             "account_source", "confidence", "reason")}
                    for l in doc.lines]
    out["company_currency"] = frappe.get_cached_value("Company", doc.company, "default_currency")
    out["cost"] = _document_cost(doc)
    out["reference"] = ref
    out["rate"] = _rate_info(doc, ref)
    if ref:
        out["entry"] = _entry_rows(ref)
    elif doc.status not in ("Queued", "Reading", "Failed"):
        out["entry"] = draft.preview(doc)
    out["duplicates"] = guard.duplicate_check(doc) if doc.status not in ("Queued", "Reading", "Submitted") \
        else {"block": [], "warn": []}
    out["recent"] = _recent(doc)
    out["can"] = _can(doc, ref, booked_elsewhere=bool(out["duplicates"]["block"]))
    return out


def _entry_rows(ref):
    if ref.doctype == "Journal Entry":
        rows = frappe.get_all("Journal Entry Account", filters={"parent": ref.name},
                              fields=["account", "party", "debit", "credit", "user_remark as remark"],
                              order_by="idx")
        je = frappe.db.get_value("Journal Entry", ref.name, ["posting_date", "cheque_no"], as_dict=True)
        return {"target": "Journal Entry", "rows": rows, "debit": sum(flt(r.debit) for r in rows),
                "credit": sum(flt(r.credit) for r in rows), "posting_date": str(je.posting_date),
                "reference": je.cheque_no, "problem": None}
    pi = frappe.db.get_value("Purchase Invoice", ref.name, ["posting_date", "bill_no", "grand_total"], as_dict=True)
    rows = frappe.get_all("Purchase Invoice Item", filters={"parent": ref.name},
                          fields=["expense_account as account", "base_net_amount as debit", "item_name as remark"],
                          order_by="idx")
    return {"target": "Purchase Invoice", "rows": rows, "debit": sum(flt(r.debit) for r in rows),
            "credit": flt(pi.grand_total), "posting_date": str(pi.posting_date), "reference": pi.bill_no,
            "problem": None}


def _recent(doc):
    """How this supplier's last invoices were booked: the accountant's memory."""
    if not doc.supplier:
        return []
    rows = frappe.get_all(DOCTYPE, filters={"supplier": doc.supplier, "company": doc.company,
                                            "status": "Submitted", "name": ("!=", doc.name)},
                          fields=["name", "invoice_no", "invoice_date", "grand_total", "currency",
                                  "reference_name", "is_manual"],
                          order_by="creation desc", limit=4)
    for r in rows:
        r.accounts = sorted({l.account for l in frappe.get_all("Expense Document Line",
                                                                 filters={"parent": r.name}, fields=["account"])
                             if l.account})
    return rows


def _can(doc, ref, booked_elsewhere=False):
    open_ = doc.status in OPEN
    submitted = bool(ref and ref.docstatus == 1)
    write = frappe.has_permission(DOCTYPE, "write", doc=doc)
    return {
        "edit": 1 if write and open_ and doc.status not in ("Queued", "Reading") and not (ref and ref.edited) else 0,
        "approve": 1 if write and open_ and doc.status not in ("Queued", "Reading", "Failed") and not submitted
                   and not booked_elsewhere and (ref or not resolve.needs_rate(doc))
                   and (ref or not (cint(doc.invoice_no_unclear) or not doc.invoice_no)) else 0,
        "manual": 1 if write and open_ and doc.status not in ("Queued", "Reading") and not submitted
                  and not booked_elsewhere else 0,
        "delete": 1 if open_ and not submitted and (frappe.has_permission(DOCTYPE, "delete", doc=doc)
                                                     or doc.owner == frappe.session.user) else 0,
        "read_again": 1 if write and open_ and doc.status not in ("Queued", "Reading")
                      and not (ref and (ref.edited or ref.docstatus)) else 0,
        "feedback": 1 if write else 0,
    }


# --- actions --------------------------------------------------------------------

@frappe.whitelist()
def upload(file_url, company=None):
    return get_document(api.upload(file_url, company))["name"]


@frappe.whitelist()
def save_review(name, values, modified=None):
    """Save what the person changed on the dashboard. The AI's untouched draft is
    dropped so Approve rebuilds it from these values."""
    values = frappe.parse_json(values) if isinstance(values, str) else values
    doc = _lock(name)
    _same_version(doc, modified)
    fields_changed = {k for k in values if k != "notes"}
    if fields_changed:
        if doc.status in ("Queued", "Reading"):
            frappe.throw(_("Wait until the AI has finished reading the document."))
        if doc.status == "Submitted":
            frappe.throw(_("{0} is already booked; only the notes can change.").format(doc.name))
        if not _drop_untouched_draft(doc):
            frappe.throw(_("The draft {0} was edited in its own form, so it is kept as it is. Finish it there, or delete that draft first.").format(doc.reference_name))
        doc.reload()
    for key in EDITABLE + ("notes",):
        if key in values:
            doc.set(key, values[key] if values[key] != "" else None)
    if "lines" in values:
        by_name = {l.name: l for l in doc.lines}
        keep = []
        for row in values["lines"]:
            line = by_name.get(row.get("name")) if row.get("name") else None
            if not line:
                line = doc.append("lines", {"account_source": "Manual", "qty": 1})
            for f in LINE_EDITABLE:
                if f in row:
                    line.set(f, row[f])
            keep.append(line)
        doc.set("lines", keep)
        for i, line in enumerate(doc.lines, 1):
            line.idx = i
    if fields_changed and doc.status in ("Needs Review", "Ready", "Draft Created", "Manual", "Failed"):
        complete = doc.lines and all(l.account for l in doc.lines) and (doc.supplier or doc.paid_with)
        doc.status = "Ready" if complete else "Needs Review"
    doc.save()
    return get_document(name)


@frappe.whitelist()
def approve(name, modified=None, notes=None, confirm_warnings=0):
    """Create the entry if needed and submit it, in one go."""
    doc = _lock(name)
    _same_version(doc, modified)
    if doc.status == "Submitted":
        frappe.throw(_("{0} is already approved as {1}.").format(doc.name, doc.reference_name),
                     title=_("Already approved"))
    if doc.status in ("Queued", "Reading"):
        frappe.throw(_("Wait until the AI has finished reading the document."))
    if doc.status == "Failed":
        frappe.throw(_("The document could not be read. Read it again, or use Make manual."))
    if notes is not None:
        doc.db_set("notes", notes or None, update_modified=False)

    ref = _reference(doc)
    found = guard.duplicate_check(doc, exclude=ref.name if ref else None)
    if found["block"]:
        frappe.throw("<br>".join(frappe.utils.escape_html(b["message"]) for b in found["block"]),
                     title=_("Already booked"))
    if found["warn"] and not cint(confirm_warnings):
        return {"confirm": found["warn"]}

    if ref and ref.docstatus == 1:
        frappe.throw(_("{0} is already submitted.").format(ref.name), title=_("Already approved"))
    if ref:
        target = frappe.get_doc(ref.doctype, ref.name)
    else:
        _require_rate(doc)
        _require_invoice_no(doc)
        if doc.reference_name:
            doc.db_set({"reference_doctype": None, "reference_name": None})
        # The check above is fresher than the status set when it was read.
        target = draft.create_draft(doc, force=1)
    doc.db_set({"approved_by": frappe.session.user, "approved_on": now_datetime()}, update_modified=False)
    target.reload()
    target.flags.expense_ai_approval = True
    target.submit()  # the submitter's own permissions; on_submit marks the document Submitted
    return {"doctype": target.doctype, "name": target.name}


@frappe.whitelist()
def open_entry(name, modified=None, notes=None, confirm_warnings=0):
    """The AI's draft, to edit and submit in its own form: created now if there is
    none yet. Submitting it there closes the document (learn.on_submit)."""
    doc = _lock(name)
    _same_version(doc, modified)
    if doc.status == "Submitted":
        frappe.throw(_("{0} is already approved as {1}.").format(doc.name, doc.reference_name),
                     title=_("Already approved"))
    if doc.status in ("Queued", "Reading"):
        frappe.throw(_("Wait until the AI has finished reading the document."))
    if doc.status == "Failed":
        frappe.throw(_("The document could not be read. Read it again, or use Make manual."))
    if notes is not None:
        doc.db_set("notes", notes or None, update_modified=False)
    ref = _reference(doc)
    if ref and ref.docstatus == 1:
        frappe.throw(_("{0} is already submitted.").format(ref.name), title=_("Already approved"))
    if ref:
        return {"doctype": ref.doctype, "name": ref.name}
    _require_rate(doc)
    _require_invoice_no(doc)

    found = guard.duplicate_check(doc)
    if found["block"]:
        frappe.throw("<br>".join(frappe.utils.escape_html(b["message"]) for b in found["block"]),
                     title=_("Already booked"))
    if found["warn"] and not cint(confirm_warnings):
        return {"confirm": found["warn"]}
    if doc.reference_name:
        doc.db_set({"reference_doctype": None, "reference_name": None})
    frappe.db.savepoint("eai_open_entry")
    try:
        target = draft.create_draft(doc, force=1)
    except frappe.ValidationError:
        # Not complete enough for the AI's entry (an account or the supplier's
        # payable is missing): the accountant finishes it in the form instead.
        frappe.db.rollback(save_point="eai_open_entry")
        frappe.clear_messages()
        doc.reload()
        target = draft.manual_entry(doc)
    return {"doctype": target.doctype, "name": target.name}


@frappe.whitelist()
def set_exchange_rate(name, rate, modified=None):
    """The accountant confirms (or corrects) the rate of a foreign invoice. An
    untouched draft built with the old rate is removed so the entry is rebuilt."""
    doc = _lock(name)
    _same_version(doc, modified)
    rate = flt(rate)
    if rate <= 0:
        frappe.throw(_("Enter the exchange rate: how many {0} for 1 {1}.").format(
            frappe.get_cached_value("Company", doc.company, "default_currency"), doc.currency))
    if doc.status not in OPEN or doc.status in ("Queued", "Reading"):
        frappe.throw(_("The rate can only be set on a pending document."))
    had_draft = bool(doc.reference_name)
    if not _drop_untouched_draft(doc):
        frappe.throw(_("The draft {0} was edited or submitted: change the rate in the journal entry itself.")
                     .format(doc.reference_name))
    values = {"exchange_rate": rate, "exchange_rate_confirmed": 1}
    if had_draft and doc.status == "Draft Created":
        values["status"] = "Needs Review"
    doc.db_set(values)
    return get_document(name)


@frappe.whitelist()
def set_invoice_no(name, invoice_no, modified=None):
    """The accountant types the invoice number the AI could not read clearly. The
    duplicate check runs again with it, and the draft is made if nothing else holds it."""
    doc = _lock(name)
    _same_version(doc, modified)
    invoice_no = re.sub(r"\s+", " ", invoice_no or "").strip()
    if not invoice_no:
        frappe.throw(_("Type the invoice number as printed on the document."))
    if doc.status not in OPEN or doc.status in ("Queued", "Reading"):
        frappe.throw(_("The invoice number can only be set on a pending document."))
    if not _drop_untouched_draft(doc):
        frappe.throw(_("The draft {0} was edited or submitted: change the reference in the journal entry itself.")
                     .format(doc.reference_name))
    doc.reload()
    doc.invoice_no = invoice_no
    doc.invoice_no_unclear = 0
    warnings = []
    for w in _warnings(doc.warnings):
        low = w.lower()
        if "invoice number" in low and ("not clear" in low or "could not be read" in low or "typed" in low):
            continue
        if w.startswith("Could not read:"):
            rest = [f.strip() for f in w[len("Could not read:"):].strip().rstrip(".").split(",")
                    if f.strip() and f.strip() != "invoice_no"]
            if not rest:
                continue
            w = "Could not read: %s." % ", ".join(rest)
        if w.startswith("No draft was created automatically"):
            continue
        warnings.append(w)
    duplicate, dup = resolve.find_duplicates(doc)
    warnings = [w for w in warnings if w not in dup] + dup
    warnings.append("Invoice number typed by %s." % frappe.utils.get_fullname(frappe.session.user))
    doc.warnings = "\n".join("• " + w for w in warnings)
    if duplicate:
        doc.status = "Duplicate"
    elif doc.status == "Draft Created":
        doc.status = "Needs Review"
    doc.flags.from_processing = True
    doc.save(ignore_permissions=True)
    settings = get_settings()
    if settings.auto_create_draft and doc.status in ("Ready", "Needs Review"):
        import json
        data = json.loads(doc.extracted_json or "{}")
        data["multiple_documents"] = False if doc.file_part else data.get("multiple_documents")
        resolve.check_unusual(doc)  # sets the holds (re-issue, amount jump) for the blockers
        if not resolve.auto_draft_blockers(doc, data):
            frappe.db.commit()
            processing.auto_draft(name, settings)
    return get_document(name)


@frappe.whitelist()
def make_manual(name, modified=None, notes=None):
    """Hand the booking to the accountant: a linked draft to finish in the
    Journal Entry form. Submitting it closes the document."""
    doc = _lock(name)
    _same_version(doc, modified)
    if doc.status == "Submitted":
        frappe.throw(_("{0} is already approved as {1}.").format(doc.name, doc.reference_name))
    if doc.status in ("Queued", "Reading"):
        frappe.throw(_("Wait until the AI has finished reading the document."))
    if notes is not None:
        doc.db_set("notes", notes or None, update_modified=False)
    ref = _reference(doc)
    if ref and ref.docstatus == 1:
        frappe.throw(_("{0} is already submitted.").format(ref.name))
    if ref:
        doc.db_set({"status": "Manual", "is_manual": 1})
        return {"doctype": ref.doctype, "name": ref.name}
    _require_rate(doc)
    if doc.reference_name:
        doc.db_set({"reference_doctype": None, "reference_name": None})
    je = draft.manual_entry(doc)
    return {"doctype": je.doctype, "name": je.name}


@frappe.whitelist()
def delete_document(name):
    """Pending documents only: the unsubmitted draft, the document and its file."""
    doc = _lock_for_delete(name)
    ref = _reference(doc)
    if doc.status == "Submitted" or (ref and ref.docstatus == 1):
        frappe.throw(_("{0} is booked in {1}. Cancel that entry first; booked documents are kept.")
                     .format(doc.name, doc.reference_name))
    if ref and ref.docstatus == 0:
        _delete_files(ref.doctype, ref.name)
        frappe.delete_doc(ref.doctype, ref.name, ignore_permissions=True, delete_permanently=True)
    frappe.db.sql("update `tabExpense Account Rule` set source_document = null where source_document = %s", name)
    _delete_files(DOCTYPE, name)
    frappe.delete_doc(DOCTYPE, name, ignore_permissions=True, delete_permanently=True)
    return "deleted"


def _lock_for_delete(name):
    if not frappe.db.sql("select name from `tabExpense Document` where name = %s for update", name):
        frappe.throw(_("Expense Document {0} no longer exists.").format(name), frappe.DoesNotExistError)
    doc = frappe.get_doc(DOCTYPE, name)
    if not (frappe.has_permission(DOCTYPE, "delete", doc=doc) or
            (doc.owner == frappe.session.user and frappe.has_permission(DOCTYPE, "write", doc=doc))):
        frappe.throw(_("Only the person who uploaded {0} or an Accounts Manager can delete it.").format(name),
                     frappe.PermissionError)
    return doc


def _delete_files(doctype, name):
    for f in frappe.get_all("File", filters={"attached_to_doctype": doctype, "attached_to_name": name}, pluck="name"):
        frappe.delete_doc("File", f, ignore_permissions=True, delete_permanently=True)


@frappe.whitelist()
def read_again(name, modified=None):
    doc = _lock(name)
    _same_version(doc, modified)
    if not _drop_untouched_draft(doc):
        frappe.throw(_("The draft {0} was edited or submitted; it would no longer match a new reading.")
                     .format(doc.reference_name))
    doc.reload()
    doc.db_set({"status": "Queued", "error": None, "warnings": None})
    processing.enqueue(name)
    return "Queued"


@frappe.whitelist()
def set_feedback(name, rating=None, reasons=None, note=None):
    doc = frappe.get_doc(DOCTYPE, name)
    doc.check_permission("write")
    reasons = frappe.parse_json(reasons) if isinstance(reasons, str) else (reasons or [])
    reasons = [r for r in reasons if r in FEEDBACK_REASONS]
    if rating not in ("Good", "Bad", None, ""):
        frappe.throw(_("Unknown rating."))
    doc.db_set({"feedback": rating or None, "feedback_reasons": "\n".join(reasons) if rating == "Bad" else None,
                "feedback_note": note or None, "feedback_by": frappe.session.user if rating else None,
                "feedback_on": now_datetime() if rating else None})
    return get_document(name)


@frappe.whitelist()
def save_notes(name, notes=None):
    doc = frappe.get_doc(DOCTYPE, name)
    doc.check_permission("write")
    doc.db_set("notes", notes or None)
    return str(doc.modified)


# --- insights -------------------------------------------------------------------

@frappe.whitelist()
def get_insights(company, days=90):
    frappe.has_permission(DOCTYPE, "read", throw=True)
    since = add_days(nowdate(), -cint(days))
    docs = frappe.get_list(
        DOCTYPE, filters={"company": company, "creation": (">=", since)},
        fields=["name", "status", "supplier", "supplier_name_read", "invoice_no", "grand_total", "currency",
                "lines_total", "lines_kept", "is_manual", "feedback", "feedback_reasons", "feedback_note",
                "feedback_by", "feedback_on", "model", "input_tokens", "output_tokens", "creation", "approved_on",
                "approved_by"],
        order_by="creation desc", page_length=5000)
    submitted = [d for d in docs if d.status == "Submitted"]
    ai_booked = [d for d in submitted if not d.is_manual]
    lines_total = sum(cint(d.lines_total) for d in ai_booked)
    lines_kept = sum(cint(d.lines_kept) for d in ai_booked)
    untouched = sum(1 for d in ai_booked if cint(d.lines_total) and d.lines_kept == d.lines_total)
    spent = frappe.db.sql("""select sum(cost), count(distinct document) from `tabExpense AI Usage`
                             where company = %s and creation >= %s""", (company, since))[0]
    hours = [(d.approved_on - d.creation).total_seconds() / 3600.0 for d in submitted
             if d.approved_on and d.creation and d.approved_on > d.creation]
    hours.sort()

    reasons = Counter()
    for d in docs:
        if d.feedback == "Bad":
            for r in (d.feedback_reasons or "").split("\n"):
                if r:
                    reasons[r] += 1

    names = [d.name for d in ai_booked]
    sources, corrected = Counter(), Counter()
    if names:
        for l in frappe.get_all("Expense Document Line", filters={"parent": ("in", names)},
                                fields=["parent", "account_source", "account", "suggested_account"]):
            src = l.account_source or "AI"
            sources[(src, "total")] += 1
            if l.suggested_account and l.account == l.suggested_account:
                sources[(src, "kept")] += 1
    for d in ai_booked:
        if cint(d.lines_total) and cint(d.lines_kept) < cint(d.lines_total):
            corrected[d.supplier or d.supplier_name_read or "?"] += 1

    weekly = Counter()
    for d in docs:
        week = d.creation.date().isocalendar()[:2]
        if d.status != "Submitted":
            outcome = "open"
        elif d.is_manual:
            outcome = "manual"
        else:
            outcome = "asis" if d.lines_kept == d.lines_total else "corrected"
        weekly[(week, outcome)] += 1
    weeks = sorted({k[0] for k in weekly})
    by_status = Counter(d.status for d in docs)

    return {
        "days": cint(days),
        "documents": len(docs),
        "submitted": len(submitted),
        "manual": sum(1 for d in submitted if d.is_manual),
        "open": sum(1 for d in docs if d.status in OPEN),
        "failed": by_status.get("Failed", 0),
        "duplicates": by_status.get("Duplicate", 0),
        "by_status": by_status,
        "accuracy": round(100.0 * lines_kept / lines_total, 1) if lines_total else None,
        "lines_total": lines_total,
        "lines_kept": lines_kept,
        "untouched": untouched,
        "ai_booked": len(ai_booked),
        "cost_total": round(flt(spent[0]), 2) if spent[0] is not None else None,
        "cost_each": round(flt(spent[0]) / spent[1], 3) if spent[1] else None,
        "cost_documents": cint(spent[1]),
        "median_hours": round(hours[len(hours) // 2], 1) if hours else None,
        "good": sum(1 for d in docs if d.feedback == "Good"),
        "bad": sum(1 for d in docs if d.feedback == "Bad"),
        "reasons": reasons.most_common(),
        "sources": [{"source": s, "total": sources[(s, "total")], "kept": sources[(s, "kept")]}
                    for s in ("Rule", "History", "AI", "Manual") if sources[(s, "total")]],
        "corrected_suppliers": corrected.most_common(8),
        "weeks": [{"label": "W%02d" % w[1], "asis": weekly[(w, "asis")], "corrected": weekly[(w, "corrected")],
                   "manual": weekly[(w, "manual")], "open": weekly[(w, "open")]} for w in weeks][-13:],
        "reports": [d for d in docs if d.feedback == "Bad"][:30],
    }


# --- AI usage ---------------------------------------------------------------------

@frappe.whitelist()
def get_usage(company, days=90):
    """Tokens and cost of every call to the AI service, from the Expense AI Usage log."""
    frappe.has_permission(DOCTYPE, "read", throw=True)
    days = cint(days) or 90
    today = getdate(nowdate())
    since = add_days(today, -days)
    rows = frappe.db.sql("""select creation, purpose, document, user, model, input_tokens, output_tokens, cost,
                                   price_known, estimated
                            from `tabExpense AI Usage` where company = %s and creation >= %s
                            order by creation""", (company, since), as_dict=True)
    total = sum(flt(r.cost) for r in rows)
    tokens_in = sum(cint(r.input_tokens) for r in rows)
    tokens_out = sum(cint(r.output_tokens) for r in rows)
    documents = {r.document for r in rows if r.document}

    # Spend over time: by week, or by month over a year; empty periods included.
    monthly = days > 120
    def bucket(d):
        return d.strftime("%Y-%m") if monthly else "%d-W%02d" % d.isocalendar()[:2]
    periods, d = [], since
    while d <= today:
        key = bucket(d)
        if key not in periods:
            periods.append(key)
        d = add_days(d, 1)
    spend = {(p, q): 0.0 for p in periods for q in usage.PURPOSES}
    for r in rows:
        key = (bucket(r.creation.date()), r.purpose or "Other")
        if key in spend:
            spend[key] += flt(r.cost)

    def group(key):
        out = {}
        for r in rows:
            g = out.setdefault(key(r), {"calls": 0, "input_tokens": 0, "output_tokens": 0, "cost": 0.0, "documents": set()})
            g["calls"] += 1
            g["input_tokens"] += cint(r.input_tokens)
            g["output_tokens"] += cint(r.output_tokens)
            g["cost"] += flt(r.cost)
            if r.document:
                g["documents"].add(r.document)
        return [dict(v, key=k, cost=round(v["cost"], 4), documents=len(v["documents"]))
                for k, v in sorted(out.items(), key=lambda kv: -kv[1]["cost"])]

    by_document = group(lambda r: r.document or "")
    top = [g for g in by_document if g["key"]][:10]
    if top:
        info = {d.name: d for d in frappe.get_all(DOCTYPE, filters={"name": ("in", [g["key"] for g in top])},
                                                  fields=["name", "supplier", "supplier_name_read", "invoice_no", "status"])}
        for g in top:
            d = info.get(g["key"])
            g.update(deleted=not d, supplier=d and (d.supplier or d.supplier_name_read), invoice_no=d and d.invoice_no,
                     status=d and d.status)

    month_start = today.replace(day=1)
    last_month_start = add_days(month_start, -1).replace(day=1)
    month = frappe.db.sql("""select sum(case when creation >= %(m)s then cost else 0 end),
                                    sum(case when creation < %(m)s then cost else 0 end)
                             from `tabExpense AI Usage` where company = %(c)s and creation >= %(lm)s""",
                          {"m": month_start, "lm": last_month_start, "c": company})[0]
    first = frappe.db.sql("""select min(creation) from `tabExpense AI Usage`
                             where company = %s and ifnull(estimated, 0) = 0""", company)[0][0]
    currency = frappe.get_cached_value("Company", company, "default_currency")
    rate = None
    if currency and currency != "USD":
        rate = frappe.db.sql("""select exchange_rate from `tabCurrency Exchange` where from_currency = 'USD'
                                and to_currency = %s order by date desc limit 1""", currency)
        rate = flt(rate[0][0]) if rate else None

    return {
        "days": days,
        "monthly": monthly,
        "total": round(total, 4),
        "calls": len(rows),
        "input_tokens": tokens_in,
        "output_tokens": tokens_out,
        "documents": len(documents),
        "per_document": round(sum(flt(r.cost) for r in rows if r.document) / len(documents), 4) if documents else None,
        "this_month": round(flt(month[0]), 4),
        "last_month": round(flt(month[1]), 4),
        "currency": currency,
        "rate": rate,
        "periods": [dict({q: round(spend[(p, q)], 4) for q in usage.PURPOSES}, key=p) for p in periods],
        "by_purpose": group(lambda r: r.purpose or "Other"),
        "by_model": [dict(g, price=usage.price(g["key"])) for g in group(lambda r: r.model or "")],
        "by_user": group(lambda r: r.user or ""),
        "top_documents": top,
        "unpriced": sum(1 for r in rows if not r.price_known),
        "estimated": sum(1 for r in rows if r.estimated),
        "log_since": str(first.date()) if first else None,
    }


# --- rules ----------------------------------------------------------------------

@frappe.whitelist()
def get_rules(company):
    return frappe.get_list("Expense Account Rule", filters={"company": company},
                           fields=["name", "enabled", "supplier", "keyword", "account", "subject_to_withholding",
                                   "times_used", "source_document", "modified"],
                           order_by="supplier asc, keyword asc", page_length=1000)


@frappe.whitelist()
def set_rule(name, enabled=None, delete=0):
    rule = frappe.get_doc("Expense Account Rule", name)
    if cint(delete):
        rule.check_permission("delete")
        rule.delete()
        return "deleted"
    rule.check_permission("write")
    rule.enabled = cint(enabled)
    rule.save()
    return rule.enabled


@frappe.whitelist()
def add_rule(company, supplier, account, keyword=None, subject_to_withholding=0):
    rule = frappe.get_doc({"doctype": "Expense Account Rule", "company": company, "supplier": supplier,
                           "account": account, "keyword": (keyword or "").strip().lower() or None,
                           "subject_to_withholding": cint(subject_to_withholding), "enabled": 1})
    rule.insert()
    return rule.name
