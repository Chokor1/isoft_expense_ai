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
        data, meta, file_hash = extract.extract(settings, doc.file)
        doc.file_hash = file_hash
        doc.model = meta["model"]
        doc.ai_calls = 1
        doc.input_tokens = meta["input_tokens"]
        doc.output_tokens = meta["output_tokens"]
        doc.extracted_json = json.dumps(data, ensure_ascii=False, indent=1)
        doc.error = None

        warnings = resolve.apply_extraction(doc, data)
        warnings += resolve.find_supplier(doc)
        duplicate, dup_warnings = resolve.find_duplicates(doc)
        warnings += dup_warnings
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
