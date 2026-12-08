# Copyright (c) 2026, ISOFT and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document


class ExpenseAccountRule(Document):
    def validate(self):
        if not self.supplier and not (self.keyword or "").strip():
            frappe.throw(_("A rule needs a supplier, a keyword, or both."))
        if frappe.get_cached_value("Account", self.account, "company") != self.company:
            frappe.throw(_("Account {0} does not belong to {1}.").format(self.account, self.company))
        if frappe.get_cached_value("Account", self.account, "is_group"):
            frappe.throw(_("Choose a ledger account, not a group."))
