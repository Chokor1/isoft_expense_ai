# Copyright (c) 2026, ISOFT and contributors
# For license information, please see license.txt

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt

from isoft_expense_ai.ai.settings import get_settings

UPLOAD_TYPES = (".pdf", ".jpg", ".jpeg", ".png", ".webp")


class ExpenseDocument(Document):
    def validate(self):
        if self.file and not self.file.lower().endswith(UPLOAD_TYPES):
            frappe.throw(_("Only PDF and image files (JPG, PNG, WEBP) can be read."))
        if self.cost_center and frappe.db.get_value("Cost Center", self.cost_center, "company") != self.company:
            frappe.throw(_("Cost center {0} does not belong to {1}.").format(self.cost_center, self.company))
        for line in self.lines:
            if line.account:
                company = frappe.get_cached_value("Account", line.account, "company")
                if company != self.company:
                    frappe.throw(_("Line {0}: account {1} belongs to {2}.").format(line.idx, line.account, company))
        if not self.flags.from_processing:
            # Edits after reading: recompute withholding from the ticked lines.
            rate = flt(get_settings().withholding_rate)
            self.withholding_total = flt(sum(flt(l.net_amount) for l in self.lines if l.withholding) * rate / 100.0, 2)
        self.title = " · ".join(x for x in (self.supplier or self.supplier_name_read, self.invoice_no) if x) or self.name

    def before_insert(self):
        self.make_file_private()

    def make_file_private(self):
        """Supplier invoices are never public files. A file another record also
        uses (same content, deduplicated by Frappe) is left where it is."""
        if not self.file or self.file.startswith("/private/"):
            return
        rows = frappe.get_all("File", filters={"file_url": self.file}, fields=["name", "attached_to_doctype"])
        # Uploading on the form leaves a second row for the unsaved "new-expense-document-1";
        # any row attached to something else means the file is shared: leave it.
        if not rows or any(r.attached_to_doctype not in (None, "", "Expense Document") for r in rows):
            return
        f = frappe.get_doc("File", rows[0].name)
        f.is_private = 1
        f.save(ignore_permissions=True)
        self.file = f.file_url

    def after_insert(self):
        if self.status == "Queued" and self.file:
            from isoft_expense_ai.ai.processing import enqueue
            enqueue(self.name)

    def on_trash(self):
        if self.reference_name and frappe.db.get_value(self.reference_doctype, self.reference_name, "docstatus") == 1:
            frappe.throw(_("{0} {1} was submitted from this document; cancel it first.")
                         .format(self.reference_doctype, self.reference_name))
