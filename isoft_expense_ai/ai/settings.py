"""Settings, read defensively.

A Single's new field is missing from tabSingles until someone saves the form
after migrate, so every value has a documented default here and nothing reads
the Single through get_single_value (which throws on a field it does not know).
"""

import frappe

DEFAULTS = {
    "enabled": 1,
    "company": None,
    "provider": "anthropic",
    "model": "claude-opus-5-5",
    "effort": "medium",
    "max_file_mb": 20,
    "target_document": "Purchase Invoice",
    "posting_date_from": "Invoice date",
    "default_cost_center": None,
    "iva_account": None,
    "withholding_account": None,
    "withholding_rate": 6.5,
    "history_min_entries": 3,
    "history_min_share": 80,
    "history_months": 18,
}

INT_FIELDS = {"enabled", "max_file_mb", "history_min_entries", "history_months"}
FLOAT_FIELDS = {"withholding_rate", "history_min_share"}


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
    out["accounts"] = allowed_accounts()
    return frappe._dict(out)


def allowed_accounts():
    """Enabled rows of the allowed-accounts table, with each account's number."""
    return frappe.db.sql(
        """
        select r.account, r.use_for, r.subject_to_withholding,
               a.account_number, a.account_name, a.company
        from `tabExpense AI Account` r
        join tabAccount a on a.name = r.account
        where r.parenttype = 'Expense AI Settings' and r.enabled = 1
        order by r.idx
        """,
        as_dict=True,
    )


def get_api_key(provider="anthropic"):
    key = frappe.conf.get("%s_api_key" % provider)
    if not key:
        frappe.throw(
            "No API key for %s. Add \"%s_api_key\" to this site's site_config.json "
            "(bench --site <site> set-config %s_api_key <key>) and run bench restart."
            % (provider, provider, provider))
    return key
