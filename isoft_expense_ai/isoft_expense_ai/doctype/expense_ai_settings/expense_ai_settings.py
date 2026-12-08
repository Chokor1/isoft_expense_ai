# Copyright (c) 2026, ISOFT and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document


class ExpenseAISettings(Document):
    def validate(self):
        seen = set()
        for row in self.accounts:
            if row.account in seen:
                frappe.throw(_("Account {0} is listed twice.").format(row.account))
            seen.add(row.account)
            if frappe.get_cached_value("Account", row.account, "is_group"):
                frappe.throw(_("Row {0}: {1} is a group; choose ledger accounts.").format(row.idx, row.account))
        if self.withholding_rate is not None and not (0 <= self.withholding_rate <= 100):
            frappe.throw(_("The withholding rate must be between 0 and 100."))
