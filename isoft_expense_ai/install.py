"""Role and sensible defaults. Only empty settings are filled, never overwritten."""

import frappe

ROLE = "Expense AI User"


def before_install():
    ensure_role()


def after_install():
    ensure_role()
    fill_default_settings()


def after_migrate():
    ensure_role()


def ensure_role():
    if not frappe.db.exists("Role", ROLE):
        frappe.get_doc({"doctype": "Role", "role_name": ROLE, "desk_access": 1}).insert(ignore_permissions=True)


def _account(company, numbers, like=None):
    for number in numbers:
        name = frappe.db.get_value("Account", {"company": company, "account_number": number, "is_group": 0}, "name")
        if name:
            return name
    if like:
        return frappe.db.get_value("Account", {"company": company, "account_name": ("like", like), "is_group": 0}, "name")
    return None


def fill_default_settings():
    s = frappe.get_single("Expense AI Settings")
    company = s.company or frappe.db.get_single_value("Global Defaults", "default_company") \
        or frappe.db.get_value("Company", {}, "name")
    if not company:
        return
    s.company = s.company or company
    s.iva_account = s.iva_account or _account(company, ("345231", "34523"), "%IVA Dedut%Outros%")
    s.withholding_account = s.withholding_account or _account(company, ("3433",), "%Reten%Fornecedor%")
    s.default_cost_center = s.default_cost_center or frappe.get_cached_value("Company", company, "cost_center")
    s.flags.ignore_mandatory = True
    s.save(ignore_permissions=True)
