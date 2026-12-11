"""Read one Expense Document end to end. Runs in the background (queue "long")."""

import json
import traceback

import frappe

from isoft_expense_ai.ai import classify, extract, resolve
from isoft_expense_ai.ai.llm import AIError
from isoft_expense_ai.ai.settings import get_settings

QUEUE = "long"


def enqueue(name):
    frappe.enqueue(
        "isoft_expense_ai.ai.processing.process",
        queue=QUEUE, timeout=900, name=name, enqueue_after_commit=True,
        job_name="expense_ai:%s" % name)


def process(name):
    doc = frappe.get_doc("Expense Document", name)
    if doc.reference_name:
        return  # a draft exists; reading again would overwrite what it was built from
    _set_status(doc, "Reading")
    settings = get_settings()
    try:
        if not settings.enabled:
            raise AIError("Expense AI is switched off in Expense AI Settings.")
        part_hint = _part_hint(doc)
        data, meta, file_hash = extract.extract(settings, doc.file, hint=part_hint, usage=_usage(doc, "Reading"))
        doc.file_hash = file_hash
        doc.model = meta["model"]
        doc.ai_calls = 1
        doc.input_tokens = meta["input_tokens"]
        doc.output_tokens = meta["output_tokens"]
        split_note = _split_file(doc, data)
        data, reread_note = _read_again_if_needed(settings, doc, data, part_hint)
        doc.extracted_json = json.dumps(data, ensure_ascii=False, indent=1)
        doc.error = None

        warnings = resolve.apply_extraction(doc, data)
        if split_note:
            warnings.append(split_note)
        if reread_note:
            warnings.append(reread_note)
        unclear = _unclear_photo(doc, data)
        if unclear:
            warnings.insert(0, unclear)
        warnings += resolve.find_supplier(doc)
        duplicate, dup_warnings = resolve.find_duplicates(doc)
        warnings += dup_warnings
        warnings += resolve.check_unusual(doc)
        if unclear:
            doc.flags.hold_draft = (doc.flags.hold_draft or []) + ["the photo is not clear enough"]
        warnings += resolve.check_amounts(doc, data.get("customer_nif"), data.get("customer_name"))

        history = resolve.supplier_history(doc.company, doc.supplier, settings.history_months)
        unresolved = resolve.choose_accounts(doc, settings, history)
        if unresolved and not duplicate:
            meta2, more = classify.classify(settings, doc, unresolved, history[1])
            warnings += more
            if meta2:
                doc.ai_calls += 1
                doc.input_tokens += meta2["input_tokens"]
                doc.output_tokens += meta2["output_tokens"]
        resolve.single_account(doc, settings)
        warnings += resolve.apply_withholding(doc, settings)

        if not doc.cost_center:
            doc.cost_center = settings.default_cost_center or frappe.get_cached_value("Company", doc.company, "cost_center")
        doc.warnings = "\n".join("• " + w for w in warnings) or None
        doc.status = resolve.final_status(doc, duplicate, warnings)
        doc.flags.from_processing = True
        doc.save(ignore_permissions=True)
        frappe.db.commit()
        if settings.auto_create_draft and doc.status in ("Ready", "Needs Review"):
            blockers = resolve.auto_draft_blockers(doc, data)
            if blockers:
                _add_warning(name, "No draft was created automatically because %s. Check the document, "
                             "then use Create draft." % "; ".join(blockers))
            else:
                auto_draft(name, settings)
    except AIError as e:
        _fail(name, str(e))
    except Exception:
        frappe.db.rollback()
        log = frappe.log_error(traceback.format_exc(), "Expense AI: reading %s failed" % name)
        _fail(name, "Unexpected error while reading the document (Error Log %s)." % getattr(log, "name", ""))
    finally:
        _notify(name)


UNCLEAR_PHOTO = "The photo is not clear enough to read. Take it again."
KEY_FIELDS = ("supplier_name", "supplier_nif", "invoice_no", "invoice_date", "grand_total", "net_total", "iva_total")


def _unclear_photo(doc, data):
    """A photo (not a PDF) the AI could not read the essentials of: the page offers to take it again."""
    if (doc.file or "").lower().endswith(".pdf"):
        return None
    unreadable = {f for f in (data.get("unreadable_fields") or []) if f in KEY_FIELDS}
    if not data.get("grand_total") or len(unreadable) >= 2:
        return UNCLEAR_PHOTO
    return None


def _part_hint(doc):
    """A document split from a file with several invoices reads only its own."""
    if not doc.file_part:
        return None
    return ("This file holds several different invoices. Read ONLY the invoice %s and ignore the other "
            "invoices (documents_in_file still lists every document in the file)." % doc.file_part)


def _part_label(g):
    parts = [g.get("invoice_no") or "without a readable number"]
    if g.get("grand_total"):
        parts.append("total %s" % resolve.fmt(g["grand_total"]))
    if g.get("invoice_date"):
        parts.append("dated %s" % g["invoice_date"])
    return ", ".join(parts)


def _split_file(doc, data):
    """Copies of one invoice (Original, Duplicado, 2a via) are read once. Each other
    invoice in the file gets its own Expense Document (same file), read on its own.
    Returns the note for the warnings, or None."""
    groups = resolve.distinct_documents(data)
    if doc.file_part or doc.source_document:
        data["multiple_documents"] = False  # this document reads one invoice of a shared file
        return "Split from %s: the file holds several invoices; this document is the invoice %s." % (
            doc.source_document, doc.file_part)
    if len(groups) <= 1:
        copies = groups[0]["copies"] if groups else 0
        if copies > 1:
            data["multiple_documents"] = False
            labels = ", ".join(groups[0]["labels"])
            return "The file holds %d copies of the same invoice%s; it was read once." % (
                copies, " (%s)" % labels if labels else "")
        return None
    # The reading describes the first invoice, or the one whose number / total it read.
    ref, total = resolve.norm_ref(data.get("invoice_no")), frappe.utils.flt(data.get("grand_total"))
    mine = next((g for g in groups if ref and g["ref"] == ref), None) or \
        next((g for g in groups if total and abs(g["grand_total"] - total) <= resolve.tolerance(total)), None) or groups[0]
    existing = set(frappe.get_all("Expense Document", filters={"source_document": doc.name}, pluck="file_part"))
    made = []
    for g in groups:
        if g is mine:
            continue
        label = _part_label(g)
        if label in existing:
            continue
        made.append(_split_off(doc, label))
    data["multiple_documents"] = False
    others = sorted(set(made) | set(frappe.get_all("Expense Document", filters={"source_document": doc.name},
                                                    pluck="name")))
    return ("The file holds %d different invoices: this document is %s; %s %s for the others."
            % (len(groups), _part_label(mine), ", ".join(others) or "documents were",
               "was created" if len(others) == 1 else "were created"))


def _split_off(doc, label):
    child = frappe.get_doc({"doctype": "Expense Document", "company": doc.company, "file": doc.file,
                            "source_document": doc.name, "file_part": label, "status": "Queued"})
    child.insert(ignore_permissions=True)  # after_insert queues its reading
    src = frappe.get_all("File", filters={"file_url": doc.file},
                         fields=["file_name", "is_private", "content_hash", "folder"], limit=1)
    if src:
        f = frappe.get_doc(dict(src[0], doctype="File", file_url=doc.file, attached_to_doctype="Expense Document",
                                attached_to_name=child.name, attached_to_field="file"))
        f.flags.ignore_duplicate_entry_error = True
        f.insert(ignore_permissions=True)
    return child.name


def _usage(doc, purpose):
    return {"purpose": purpose, "document": doc.name, "company": doc.company}


def _read_again_if_needed(settings, doc, data, part_hint=None):
    """When a reading does not add up (lines vs net total, net + IVA vs total), the
    file is read once more with what went wrong; the reading with fewer problems
    is kept. A covered or faded receipt is often read right the second time."""
    problems = resolve.reading_problems(data)
    if not problems or not data.get("is_supplier_document") or data.get("multiple_documents"):
        return data, None
    hint = ("A first reading of this document did not add up: %s. Read it again carefully: check every amount "
            "digit by digit, that the lines add up to the net total and that net + IVA is the total. If a value "
            "is covered or unclear, return null instead of a guess." % "; ".join(problems))
    second, meta, _hash = extract.extract(settings, doc.file, hint=(part_hint + "\n\n" + hint) if part_hint else hint,
                                          usage=_usage(doc, "Second reading"))
    second["multiple_documents"] = data.get("multiple_documents")  # the split was decided on the first reading
    doc.ai_calls += 1
    doc.input_tokens += meta["input_tokens"]
    doc.output_tokens += meta["output_tokens"]
    problems2 = resolve.reading_problems(second)
    if len(problems2) < len(problems):
        return second, ("Read twice: the first reading did not add up (%s); the second did%s."
                        % ("; ".join(problems), "" if not problems2 else " better"))
    return data, "Read twice: it did not add up either time (%s)." % "; ".join(problems)


def auto_draft(name, settings):
    """Create the draft straight after reading; submit it too when allowed.

    A draft that cannot be built (no supplier, a line without an account) is
    not an error: the reason is added to the warnings and the person finishes
    it from the Expense Document as before.
    """
    from isoft_expense_ai.ai import draft

    doc = frappe.get_doc("Expense Document", name)
    was_ready = doc.status == "Ready"
    try:
        target = draft.create_draft(doc)
        frappe.db.commit()
    except Exception as e:
        frappe.db.rollback()
        if isinstance(e, frappe.PermissionError):
            frappe.clear_messages()
            reason = ("%s cannot create a %s. Give them the Accounts User role, or let an accountant "
                      "use Create draft." % (frappe.session.user, settings.target_document))
        else:
            reason = _plain(e)
        _add_warning(name, "Draft not created automatically: %s" % reason)
        frappe.db.set_value("Expense Document", name, "status", "Needs Review", update_modified=False)
        frappe.db.commit()
        return
    if not (settings.auto_submit and was_ready):
        return
    limit = settings.auto_submit_limit
    if limit and abs(target.get("grand_total") or target.get("total_debit") or 0) > limit:
        _add_warning(name, "Left as a draft: the total is above the automatic submit limit.")
        return
    try:
        target.reload()
        target.flags.expense_ai_auto_submit = True
        target.submit()
        frappe.db.commit()
    except Exception as e:
        frappe.db.rollback()
        _add_warning(name, "Draft not submitted automatically: %s" % _plain(e))


def _plain(e):
    """The message a person would have seen: the last msgprint if there is one
    (a missing mandatory field explains itself there), else the exception."""
    import json as _json
    text = ""
    for raw in reversed(getattr(frappe.local, "message_log", None) or []):
        try:
            text = _json.loads(raw).get("message") if isinstance(raw, str) else raw.get("message")
        except Exception:
            text = raw
        if text:
            break
    frappe.clear_messages()
    text = frappe.utils.strip_html(text or str(e) or e.__class__.__name__).strip()
    return text.replace("Error: ", "")[:300]


def _add_warning(name, message):
    current = frappe.db.get_value("Expense Document", name, "warnings") or ""
    frappe.db.set_value("Expense Document", name, "warnings",
                        (current + "\n" if current else "") + "• " + message, update_modified=False)
    frappe.db.commit()


def _set_status(doc, status):
    frappe.db.set_value("Expense Document", doc.name, "status", status, update_modified=False)
    frappe.db.commit()
    _notify(doc.name)


def _fail(name, message):
    frappe.db.rollback()
    frappe.db.set_value("Expense Document", name, {"status": "Failed", "error": message})
    frappe.db.commit()


def _notify(name):
    try:
        frappe.publish_realtime("expense_ai_update", {"name": name}, after_commit=False)
        frappe.get_doc("Expense Document", name).notify_update()
    except Exception:
        pass
