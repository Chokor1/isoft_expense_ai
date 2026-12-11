"""Endpoints used by the Expense Document form, list and settings."""

import frappe
from frappe import _

from isoft_expense_ai.ai import draft, processing
from isoft_expense_ai.ai.settings import get_settings

UPLOAD_TYPES = (".pdf", ".jpg", ".jpeg", ".png", ".webp")
EXCLUDED_ACCOUNT_TYPES = ("Cost of Goods Sold", "Stock Adjustment", "Depreciation", "Round Off",
                          "Temporary", "Capital Work in Progress", "Accumulated Depreciation")
WITHHOLDING_HINTS = ("com retenc", "honorar", "vigilanc", "avenca")


def _default_company():
    return get_settings().company or frappe.defaults.get_user_default("Company") \
        or frappe.db.get_single_value("Global Defaults", "default_company")


@frappe.whitelist()
def upload(file_url, company=None):
    """Create an Expense Document for an uploaded file and start reading it."""
    frappe.has_permission("Expense Document", "create", throw=True)
    if not (file_url or "").lower().endswith(UPLOAD_TYPES):
        frappe.throw(_("Only PDF and image files (JPG, PNG, WEBP) can be read."))
    doc = frappe.get_doc({"doctype": "Expense Document", "company": company or _default_company(), "file": file_url})
    doc.insert()
    frappe.db.sql(
        """update tabFile set attached_to_doctype = 'Expense Document', attached_to_name = %s,
               attached_to_field = 'file'
           where file_url = %s and ifnull(attached_to_name, '') = ''""",
        (doc.name, doc.file))  # doc.file: the private URL after before_insert moved it
    return doc.name


@frappe.whitelist()
def read_again(name):
    doc = frappe.get_doc("Expense Document", name)
    doc.check_permission("write")
    if doc.reference_name:
        frappe.throw(_("A draft already exists ({0}). Delete or cancel it first.").format(doc.reference_name))
    doc.db_set({"status": "Queued", "error": None})
    processing.enqueue(name)
    return "Queued"


@frappe.whitelist()
def create_draft(name, force=0):
    doc = frappe.get_doc("Expense Document", name)
    doc.check_permission("write")
    target = draft.create_draft(doc, force=frappe.utils.cint(force))
    return {"doctype": target.doctype, "name": target.name}


@frappe.whitelist()
def settings_info():
    s = get_settings()
    return {"target_document": s.target_document, "enabled": s.enabled}


@frappe.whitelist()
def expense_accounts(company):
    """Leaf expense accounts of a company, to fill the allowed-accounts table."""
    frappe.only_for(("System Manager", "Accounts Manager"))
    rows = frappe.db.sql(
        """select name, account_number, account_name, ifnull(account_type, '') account_type
           from tabAccount
           where company = %s and root_type = 'Expense' and is_group = 0 and disabled = 0
           order by lft""",
        company, as_dict=True)
    out = []
    for r in rows:
        if r.account_type in EXCLUDED_ACCOUNT_TYPES:
            continue
        name = frappe.utils.cstr(r.account_name).lower()
        plain = name.replace("ç", "c").replace("ã", "a").replace("á", "a").replace("ê", "e")
        out.append({"account": r.name, "subject_to_withholding": 1 if any(h in plain for h in WITHHOLDING_HINTS) else 0})
    return out


@frappe.whitelist()
def test_connection():
    frappe.only_for(("System Manager", "Accounts Manager"))
    from isoft_expense_ai.ai.llm import call_json
    s = get_settings()
    data, meta = call_json(
        s, [{"type": "text", "text": "You answer health checks."}],
        [{"type": "text", "text": "Return ok = true."}],
        {"type": "object", "additionalProperties": False, "required": ["ok"], "properties": {"ok": {"type": "boolean"}}},
        max_tokens=2000, usage={"purpose": "Connection test",
                                         "company": s.company or frappe.defaults.get_user_default("Company")})
    return {"ok": bool(data.get("ok")), "model": meta["model"],
            "input_tokens": meta["input_tokens"], "output_tokens": meta["output_tokens"]}
