// Copyright (c) 2026, ISOFT and contributors
// For license information, please see license.txt

frappe.listview_settings['Expense Document'] = {
	add_fields: ['status', 'reference_doctype', 'reference_name', 'grand_total', 'currency'],

	get_indicator(doc) {
		const colors = {
			Queued: 'gray',
			Reading: 'blue',
			'Needs Review': 'orange',
			Ready: 'green',
			'Draft Created': 'purple',
			Submitted: 'green',
			Failed: 'red',
			Duplicate: 'red',
		};
		return [__(doc.status), colors[doc.status] || 'gray', 'status,=,' + doc.status];
	},

	onload(listview) {
		listview.page.add_inner_button(__('Upload invoices'), () => {
			new frappe.ui.FileUploader({
				allow_multiple: true,
				make_attachments_public: false,
				restrictions: { allowed_file_types: ['.pdf', '.jpg', '.jpeg', '.png', '.webp'] },
				on_success(file) {
					frappe.call({
						method: 'isoft_expense_ai.api.upload',
						args: { file_url: file.file_url },
					}).then(() => listview.refresh());
				},
			});
		});

		frappe.realtime.on('expense_ai_update', () => {
			if (frappe.get_route_str() === 'List/Expense Document/List') listview.refresh();
		});
	},
};
