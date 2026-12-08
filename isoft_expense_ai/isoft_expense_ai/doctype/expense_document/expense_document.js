// Copyright (c) 2026, ISOFT and contributors
// For license information, please see license.txt

const EXPENSE_AI_BUSY = ['Queued', 'Reading'];

frappe.ui.form.on('Expense Document', {
	setup(frm) {
		frm.set_query('supplier', () => ({ filters: { disabled: 0 } }));
		frm.set_query('cost_center', () => ({ filters: { company: frm.doc.company, is_group: 0 } }));
		frm.set_query('account', 'lines', () => ({
			filters: { company: frm.doc.company, is_group: 0, root_type: 'Expense' },
		}));
	},

	onload(frm) {
		// Background reading finishes while the form is open: reload when told.
		if (!frm.__expense_ai_listener) {
			frm.__expense_ai_listener = true;
			frappe.realtime.on('expense_ai_update', (data) => {
				if (data && data.name === frm.doc.name && !frm.is_dirty()) frm.reload_doc();
			});
		}
	},

	refresh(frm) {
		expense_ai.render_preview(frm);
		expense_ai.show_status(frm);
		expense_ai.add_buttons(frm);
		expense_ai.poll(frm);
	},

	file(frm) {
		expense_ai.render_preview(frm);
	},
});

window.expense_ai = {
	render_preview(frm) {
		const wrapper = frm.get_field('preview').$wrapper;
		wrapper.empty();
		const url = frm.doc.file;
		if (!url) {
			wrapper.html(`<div class="text-muted small">${__('Attach the invoice to see it here.')}</div>`);
			return;
		}
		const safe = encodeURI(url);
		if (url.toLowerCase().endsWith('.pdf')) {
			$(`<iframe title="${__('Invoice')}" style="width:100%;height:860px;border:1px solid var(--border-color);border-radius:var(--border-radius)"></iframe>`)
				.attr('src', safe + '#view=FitH')
				.appendTo(wrapper);
		} else {
			$(`<img alt="${__('Invoice')}" style="max-width:100%;border:1px solid var(--border-color);border-radius:var(--border-radius)">`)
				.attr('src', safe)
				.appendTo(wrapper);
		}
		$(`<a class="small" target="_blank" rel="noopener">${__('Open in a new tab')}</a>`).attr('href', safe).appendTo(wrapper);
	},

	show_status(frm) {
		frm.set_intro('');
		const d = frm.doc;
		if (frm.is_new()) return;
		if (EXPENSE_AI_BUSY.includes(d.status)) {
			frm.set_intro(__('Reading the invoice. This usually takes 10 to 40 seconds; the form refreshes by itself.'), 'blue');
		} else if (d.status === 'Failed') {
			frm.set_intro(__('Reading failed: {0}', [frappe.utils.escape_html(d.error || '')]), 'red');
		} else if (d.status === 'Duplicate') {
			frm.set_intro(__('This looks like a duplicate. See the warnings below before creating anything.'), 'red');
		} else if (d.status === 'Needs Review') {
			frm.set_intro(__('Read. Some points need checking: see Warnings, and lines whose confidence is not high.'), 'orange');
		} else if (d.status === 'Ready') {
			frm.set_intro(__('Read and checked with no warnings. Review the lines, then create the draft.'), 'green');
		} else if (d.reference_name) {
			frm.set_intro(__('{0} {1} was created from this document.', [d.reference_doctype, d.reference_name]), 'green');
		}
	},

	add_buttons(frm) {
		const d = frm.doc;
		if (frm.is_new()) return;
		if (d.reference_name) {
			frm.add_custom_button(__('Open {0}', [__(d.reference_doctype)]), () =>
				frappe.set_route('Form', d.reference_doctype, d.reference_name));
			return;
		}
		if (!EXPENSE_AI_BUSY.includes(d.status)) {
			frm.add_custom_button(__('Read again'), () => {
				frappe.confirm(__('Read the file again? Changes made on this form will be replaced.'), () => {
					frappe.call({
						method: 'isoft_expense_ai.api.read_again',
						args: { name: d.name },
						freeze: true,
						callback: () => frm.reload_doc(),
					});
				});
			});
		}
		if (['Ready', 'Needs Review', 'Duplicate'].includes(d.status)) {
			frappe.call({ method: 'isoft_expense_ai.api.settings_info' }).then((r) => {
				const target = (r.message && r.message.target_document) || 'Purchase Invoice';
				const make = (force) => {
					const go = () => frappe.call({
						method: 'isoft_expense_ai.api.create_draft',
						args: { name: frm.doc.name, force: force ? 1 : 0 },
						freeze: true,
						freeze_message: __('Creating the draft...'),
					}).then((res) => {
						if (res.message) frappe.set_route('Form', res.message.doctype, res.message.name);
					});
					if (frm.is_dirty()) frm.save().then(go); else go();
				};
				if (d.status === 'Duplicate') {
					frm.add_custom_button(__('Create {0} anyway', [__(target)]), () =>
						frappe.confirm(__('The warnings say this invoice may already be booked. Create it anyway?'), () => make(true)));
				} else {
					frm.add_custom_button(__('Create draft {0}', [__(target)]), () => make(false)).addClass('btn-primary');
				}
			});
		}
	},

	poll(frm) {
		// Realtime is the fast path; polling covers a worker whose message never arrives.
		clearTimeout(frm.__expense_ai_timer);
		if (frm.is_new() || !EXPENSE_AI_BUSY.includes(frm.doc.status)) return;
		frm.__expense_ai_timer = setTimeout(() => {
			if (frm.doc.doctype !== 'Expense Document') return;
			frappe.db.get_value('Expense Document', frm.doc.name, 'status').then((r) => {
				const status = r.message && r.message.status;
				if (status && status !== frm.doc.status && !frm.is_dirty()) frm.reload_doc();
				else expense_ai.poll(frm);
			});
		}, 4000);
	},
};
