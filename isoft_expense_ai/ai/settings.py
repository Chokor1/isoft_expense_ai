"""Settings, read defensively.

A Single's new field is missing from tabSingles until someone saves the form
after migrate, so every value has a documented default here and nothing reads
the Single through get_single_value (which throws on a field it does not know).
"""

import frappe

DEFAULTS = {
    "enabled": 1,
    "company": None,
    "provider": "OpenAI",
    "model": "claude-opus-5-5",
    "openai_model": "gpt-5.6-terra",
    "openai_classify_model": "gpt-5.6-luna",
    "effort": "medium",
    "max_file_mb": 20,
    "target_document": "Journal Entry",
    "posting_date_from": "Invoice date",
    "default_cost_center": None,
    "iva_account": None,
    "withholding_account": None,
    "withholding_rate": 6.5,
    "history_min_entries": 3,
    "history_min_share": 80,
    "history_months": 18,
    "one_account_per_invoice": 0,
    "auto_create_draft": 1,
    "auto_submit": 0,
    "auto_submit_limit": 0,
}

INT_FIELDS = {"enabled", "max_file_mb", "history_min_entries", "history_months", "auto_create_draft", "auto_submit",
              "one_account_per_invoice"}
FLOAT_FIELDS = {"withholding_rate", "history_min_share", "auto_submit_limit"}


def get_settings():
    rows = frappe.db.sql(
        "select field, value from tabSingles where doctype = 'Expense AI Settings'", as_dict=True)
    stored = {r.field: r.value for r in rows}
    out = {}
    for key, default in DEFAULTS.items():
        value = stored.get(key)
        if value in (None, ""):
            value = default
        if key in INT_FIELDS:
            value = int(float(value or 0))
        elif key in FLOAT_FIELDS:
            value = float(value or 0)
        out[key] = value
    out["provider"] = "anthropic" if str(out["provider"]).lower() == "anthropic" else "openai"
    out["accounts"] = allowed_accounts()
    return frappe._dict(out)


def allowed_accounts():
    """Enabled rows of the allowed-accounts table, with each account's number."""
    return frappe.db.sql(
        """
        select r.account, r.use_for, r.subject_to_withholding, r.iva_not_deductible,
               a.account_number, a.account_name, a.company
        from `tabExpense AI Account` r
        join tabAccount a on a.name = r.account
        where r.parenttype = 'Expense AI Settings' and r.enabled = 1
        order by r.idx
        """,
        as_dict=True,
    )


def get_api_key(provider="openai"):
    """OpenAI: the encrypted field in Expense AI Settings, else site_config.
    Claude: site_config only (anthropic_api_key)."""
    key = None
    if provider == "openai":
        from frappe.utils.password import get_decrypted_password
        key = get_decrypted_password("Expense AI Settings", "Expense AI Settings", "openai_api_key",
                                     raise_exception=False)
    key = key or frappe.conf.get("%s_api_key" % provider)
    if not key:
        if provider == "openai":
            frappe.throw("No OpenAI API key. Paste it in Expense AI Settings > OpenAI API key.")
        frappe.throw(
            "No API key for Claude. Add \"anthropic_api_key\" to this site's site_config.json "
            "(bench --site <site> set-config anthropic_api_key <key>) and run bench restart.")
    return key
