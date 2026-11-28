import base64
import io
from datetime import timedelta

from odoo import fields
from odoo.exceptions import AccessError, UserError, ValidationError
from odoo.tests import tagged
from odoo.tools import mute_logger

from odoo.addons.point_of_sale.tests.common import TestPoSCommon
from odoo.addons.axs_pos_retail.models.compat import binary_bytes

# 1x1 transparent PNG used as a signature
SIGNATURE = ('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=')


@tagged('post_install', '-at_install', 'axs_pr')
class TestPosRetail(TestPoSCommon):

    @classmethod
    def setUpClass(cls, *args, **kwargs):
        super().setUpClass(*args, **kwargs)
        cls.product_a = cls.create_product('AXS Retail A', cls.categ_basic, 30.0, 10.0)
        cls.product_b = cls.create_product('AXS Retail B', cls.categ_basic, 20.0, 5.0)
        cls.product_a.write({'default_code': 'AXS-RA', 'weight': 1.5, 'volume': 0.25, 'purchase_ok': True})
        cls.product_b.write({'default_code': 'AXS-RB', 'purchase_ok': True})
        cls.rounding = cls.env.ref('axs_pos_retail.product_rounding')

    def setUp(self):
        super().setUp()
        self.config = self.basic_config

    # ------------------------------------------------------------------ helpers
    def _sync(self, data):
        Order = self.env['pos.order']
        if hasattr(Order, 'sync_from_ui'):  # Odoo 18+
            ids = [order['id'] for order in Order.sync_from_ui([data])['pos.order']]
            return Order.browse(ids).filtered(lambda order: order.uuid == data.get('uuid')) or Order.browse(ids)[:1]
        return Order.browse([order['id'] for order in Order.create_from_ui([data])])

    def _set_order_values(self, data, values):
        (data['data'] if 'data' in data else data).update(values)
        return data

    # ------------------------------------------------------------------ data for the point of sale
    def test_retail_data(self):
        template_a = self.product_a.product_tmpl_id
        template_a.write({'axs_min_price': 25.0, 'axs_suggested_product_ids': [(6, 0, self.product_b.ids)]})
        self.env['axs.product.barcode'].create({'name': ' AXS-EXTRA-1 ', 'product_id': self.product_a.id})
        self.customer.axs_pos_max_discount = 15
        product_set = self.env['axs.pos.product.set'].create({
            'name': 'Starter kit',
            'line_ids': [(0, 0, {'product_id': self.product_a.id, 'qty': 2}),
                         (0, 0, {'product_id': self.product_b.id, 'qty': 1})],
        })
        self.config.write({
            'axs_min_price': True, 'axs_suggestions': True, 'axs_extra_barcodes': True, 'axs_show_weight': True,
            'axs_show_volume': True, 'axs_customer_max_discount': True, 'axs_product_sets': True,
            'axs_note_presets': True,
        })
        data = self.config.axs_retail_data()
        self.assertEqual(data['min_prices'][self.product_a.id], 25.0)
        self.assertEqual(data['suggestions'][self.product_a.id], self.product_b.ids)
        self.assertEqual(data['barcodes']['AXS-EXTRA-1'], self.product_a.id, "barcodes are stored trimmed")
        self.assertEqual(data['weights'][self.product_a.id], 1.5)
        self.assertEqual(data['volumes'][self.product_a.id], 0.25)
        self.assertEqual(data['partner_limits'][self.customer.id], 15)
        sets = {s['id']: s for s in data['sets']}
        self.assertEqual(sets[product_set.id]['lines'][0], {'product_id': self.product_a.id, 'qty': 2})
        self.assertTrue(data['notes'], "the note presets of the module data are offered")
        self.assertFalse(data['has_pin'])
        self.assertEqual(self.config.axs_partner_limit(self.customer.id), 15)
        # options turned off send nothing
        self.config.write({'axs_min_price': False, 'axs_product_sets': False})
        data = self.config.axs_retail_data()
        self.assertFalse(data['min_prices'])
        self.assertFalse(data['sets'])
        # a set limited to another point of sale is not offered here
        other_set = product_set.copy({'name': 'Other kit'})
        self.config.write({'axs_product_sets': True, 'axs_product_set_ids': [(6, 0, product_set.ids)]})
        ids = [s['id'] for s in self.config.axs_retail_data()['sets']]
        self.assertIn(product_set.id, ids)
        self.assertNotIn(other_set.id, ids)

    def test_constraints(self):
        with self.assertRaises(ValidationError):
            self.customer.axs_pos_max_discount = 120
        with self.assertRaises(ValidationError):
            self.product_a.product_tmpl_id.axs_min_price = -1
        with self.assertRaises(ValidationError):
            self.env['axs.pos.product.set'].create({'name': 'Bad', 'line_ids': [(0, 0, {
                'product_id': self.product_a.id, 'qty': 0})]})
        with self.assertRaises(ValidationError):
            self.config.write({'axs_rounding': True, 'axs_rounding_product_id': self.rounding.id,
                               'axs_rounding_step': 0})
        with self.assertRaises(ValidationError):
            self.config.write({'axs_advance_payment': True, 'axs_advance_journal_ids': [(5, 0, 0)]})
        self.product_b.barcode = 'AXS-MAIN-B'
        with self.assertRaises(ValidationError):
            self.env['axs.product.barcode'].create({'name': 'AXS-MAIN-B', 'product_id': self.product_a.id})
        self.env['axs.product.barcode'].create({'name': 'AXS-DUP', 'product_id': self.product_a.id})
        with self.assertRaises(Exception), mute_logger('odoo.sql_db'):
            with self.cr.savepoint():
                self.env['axs.product.barcode'].create({'name': 'AXS-DUP', 'product_id': self.product_b.id})
        # barcodes added from the product form find the single variant themselves
        barcode = self.env['axs.product.barcode'].create({'name': 'AXS-TMPL',
                                                          'product_tmpl_id': self.product_b.product_tmpl_id.id})
        self.assertEqual(barcode.product_id, self.product_b)
        # opening the point of sale needs the rounding product
        self.config.write({'axs_rounding': True, 'axs_rounding_product_id': False, 'axs_rounding_step': 1})
        with self.assertRaises(UserError):
            self.config.open_ui()

    def test_default_customer_is_loaded(self):
        partner = self.env['res.partner'].create({'name': 'AXS Walk-in'})
        self.config.axs_default_partner_id = partner
        self.assertIn(partner.id, [row[0] for row in self.config.get_limited_partners_loading()])

    def test_rounding_product_is_loaded(self):
        self.config.write({'axs_rounding': True, 'axs_rounding_product_id': self.rounding.id})
        self.assertIn(self.rounding, self.config._axs_special_products())

    # ------------------------------------------------------------------ manager PIN
    def test_manager_pin(self):
        with self.assertRaises(ValidationError):
            self.config.axs_manager_pin = '12a4'
        with self.assertRaises(ValidationError):
            self.config.axs_manager_pin = '12'
        self.config.axs_manager_pin = '2468'
        stored = self.config.sudo().axs_manager_pin_hash
        self.assertTrue(stored and '2468' not in stored, "only a salted fingerprint is stored")
        self.assertTrue(self.config.axs_manager_pin_set)
        self.assertFalse(self.config.axs_manager_pin, "the PIN is never read back")
        self.assertTrue(self.config.axs_retail_data()['has_pin'])
        self.assertTrue(self.config.axs_check_manager_pin('2468', 'test')['ok'])
        self.assertEqual(self.config.axs_check_manager_pin('1111')['message'], 'Wrong PIN.')
        for _attempt in range(5):
            self.config.axs_check_manager_pin('0000')
        result = self.config.axs_check_manager_pin('2468')
        self.assertFalse(result['ok'], "the right PIN is refused after too many wrong ones")
        self.assertIn('Too many', result['message'])
        from odoo.addons.axs_pos_retail.models import pos_config as module
        module._pin_failures.clear()
        self.assertTrue(self.config.axs_check_manager_pin('2468')['ok'])
        # cashiers can check a PIN but cannot read or change it
        cashier = self.env['res.users'].create({
            'name': 'AXS Cashier', 'login': 'axs_retail_cashier',
            'groups_id' if 'groups_id' in self.env['res.users']._fields else 'group_ids':
                [(6, 0, [self.env.ref('point_of_sale.group_pos_user').id])],
        })
        config = self.config.with_user(cashier)
        self.assertTrue(config.axs_check_manager_pin('2468')['ok'])
        with self.assertRaises(Exception):
            config.axs_clear_manager_pin()
        self.config.axs_clear_manager_pin()
        self.assertFalse(self.config.axs_check_manager_pin('2468')['ok'])

    def test_access_rights(self):
        cashier = self.env['res.users'].create({
            'name': 'AXS Retail Cashier', 'login': 'axs_retail_cashier2',
            'groups_id' if 'groups_id' in self.env['res.users']._fields else 'group_ids':
                [(6, 0, [self.env.ref('base.group_user').id, self.env.ref('point_of_sale.group_pos_user').id])],
        })
        product_set = self.env['axs.pos.product.set'].create({'name': 'Kit', 'line_ids': [
            (0, 0, {'product_id': self.product_a.id, 'qty': 1})]})
        as_cashier = lambda model: self.env[model].with_user(cashier)
        # cashiers read what the point of sale needs, managers change it
        self.assertTrue(as_cashier('axs.pos.product.set').browse(product_set.id).name)
        with self.assertRaises(AccessError):
            as_cashier('axs.pos.product.set').browse(product_set.id).write({'name': 'Changed'})
        with self.assertRaises(AccessError):
            as_cashier('axs.pos.note.preset').create({'name': 'New note'})
        with self.assertRaises(AccessError):
            as_cashier('axs.pos.report.wizard').create({'report_type': 'z'})
        with self.assertRaises(AccessError):
            as_cashier('axs.pos.order.import').create({'file': 'eA==', 'session_id': 1})
        self.assertFalse(as_cashier('pos.config').browse(self.config.id).axs_manager_pin_set)
        # the point of sale data is available to cashiers
        self.assertIn('sets', self.config.with_user(cashier).axs_retail_data())

    # ------------------------------------------------------------------ documents from the point of sale
    def test_purchase_order(self):
        with self.assertRaises(UserError):
            self.config.axs_create_purchase_order({'partner_id': self.customer.id,
                                                   'lines': [{'product_id': self.product_a.id, 'qty': 1}]})
        self.config.axs_purchase = True
        with self.assertRaises(UserError):
            self.config.axs_create_purchase_order({'partner_id': False, 'lines': []})
        with self.assertRaises(UserError):
            self.config.axs_create_purchase_order({'partner_id': self.customer.id,
                                                   'lines': [{'product_id': self.product_a.id, 'qty': -2}]})
        result = self.config.axs_create_purchase_order({
            'partner_id': self.customer.id,
            'lines': [{'product_id': self.product_a.id, 'qty': 3}, {'product_id': self.product_b.id, 'qty': 1}],
        })
        order = self.env['purchase.order'].browse(result['id'])
        self.assertEqual(order.state, 'draft')
        self.assertEqual(order.partner_id, self.customer)
        self.assertEqual(order.origin, self.config.name)
        self.assertEqual(sorted(order.order_line.mapped('product_qty')), [1.0, 3.0])
        self.config.axs_purchase_confirm = True
        result = self.config.axs_create_purchase_order({'partner_id': self.customer.id, 'lines': [
            {'product_id': self.product_a.id, 'qty': 1}]})
        self.assertEqual(result['state'], 'purchase')

    def test_advance_payment(self):
        journal = self.env['account.journal'].search([('type', '=', 'bank'), ('company_id', '=', self.company.id)],
                                                     limit=1)
        self.config.write({'axs_advance_payment': True, 'axs_advance_journal_ids': [(6, 0, journal.ids)]})
        self.assertEqual(self.config.axs_retail_data()['journals'], [{'id': journal.id, 'name': journal.name}])
        with self.assertRaises(UserError):
            self.config.axs_register_advance({'partner_id': self.customer.id, 'journal_id': journal.id, 'amount': 0})
        other = self.env['account.journal'].search([('type', '=', 'cash'), ('company_id', '=', self.company.id),
                                                    ('id', '!=', journal.id)], limit=1)
        if other:
            with self.assertRaises(UserError):
                self.config.axs_register_advance({'partner_id': self.customer.id, 'journal_id': other.id,
                                                  'amount': 10})
        result = self.config.axs_register_advance({'partner_id': self.customer.id, 'journal_id': journal.id,
                                                   'amount': 75.5, 'memo': 'Deposit for a sofa'})
        payment = self.env['account.payment'].browse(result['id'])
        self.assertIn(payment.state, ('posted', 'in_process', 'paid'), "the payment is posted")
        self.assertEqual(payment.partner_id, self.customer.commercial_partner_id)
        self.assertEqual(payment.amount, 75.5)
        self.assertEqual(payment.payment_type, 'inbound')

    def test_expired_lots(self):
        self.assertEqual(self.config.axs_check_lots([[self.product_a.id, 'LOT1']]), [])
        if 'expiration_date' not in self.env['stock.lot']._fields:
            return  # expiration dates need the Expiration Dates setting (product_expiry)
        self.config.axs_block_expired = True
        self.product_a.tracking = 'lot'
        Lot = self.env['stock.lot']
        Lot.create({'name': 'OLD', 'product_id': self.product_a.id, 'company_id': self.company.id,
                    'expiration_date': fields.Datetime.now() - timedelta(days=2)})
        Lot.create({'name': 'NEW', 'product_id': self.product_a.id, 'company_id': self.company.id,
                    'expiration_date': fields.Datetime.now() + timedelta(days=30)})
        problems = self.config.axs_check_lots([[self.product_a.id, 'OLD'], [self.product_a.id, 'NEW']])
        self.assertEqual(len(problems), 1)
        self.assertIn('OLD', problems[0])

    # ------------------------------------------------------------------ orders
    def test_order_note_and_signature_saved(self):
        self.open_new_session()
        data = self.create_ui_order_data([(self.product_a, 1)], customer=self.customer)
        self._set_order_values(data, {'axs_note': 'Gift wrap, please', 'axs_signature': SIGNATURE,
                                      'axs_signed_by': 'Jane Doe', 'axs_approval_log': 'Price below minimum'})
        order = self._sync(data)
        self.assertEqual(order.axs_note, 'Gift wrap, please')
        self.assertEqual(order.axs_signed_by, 'Jane Doe')
        self.assertTrue(order.axs_signature)
        self.assertEqual(order.axs_approval_log, 'Price below minimum')
        # PDF rendering is switched off in tests: the report gives its HTML instead
        self.assertTrue(self.env['ir.actions.report']._render_qweb_pdf('axs_pos_retail.report_pos_receipt',
                                                                       order.ids)[0])
        html = self.env['ir.actions.report']._render_qweb_html('axs_pos_retail.report_pos_receipt', order.ids)[0]
        self.assertIn(b'Gift wrap, please', html)
        self.assertIn(b'Jane Doe', html)
        if hasattr(order, 'message_post'):
            order.message_post(body='Checked by the manager')

    def test_import_orders(self):
        session = self.open_new_session()
        csv_data = (
            'Order,Date,Customer,Product,Quantity,Price,Discount,Payment Method,Note\n'
            'IMP-1,2026-01-15 10:30:00,%(customer)s,AXS-RA,2,,10,,First note\n'
            'IMP-1,,,AXS-RB,1,18,,,\n'
            'IMP-2,2026-01-16,,AXS-RB,3,,,,\n'
        ) % {'customer': self.customer.name}
        wizard = self.env['axs.pos.order.import'].create({
            'file': base64.b64encode(csv_data.encode()).decode(), 'filename': 'orders.csv', 'session_id': session.id})
        action = wizard.action_import()
        orders = self.env['pos.order'].browse(action['domain'][0][2])
        self.assertEqual(len(orders), 2)
        first = orders.filtered(lambda o: o.partner_id == self.customer)
        self.assertEqual(first.state, 'paid')
        self.assertEqual(len(first.lines), 2)
        line_a = first.lines.filtered(lambda l: l.product_id == self.product_a)
        self.assertEqual(line_a.discount, 10)
        self.assertAlmostEqual(first.amount_paid, first.amount_total)
        self.assertEqual(first.axs_note, 'First note')
        self.assertEqual(fields.Datetime.to_string(first.date_order)[:10], '2026-01-15')
        self.assertAlmostEqual(first.lines.filtered(lambda l: l.product_id == self.product_b).price_unit, 18)
        # wrong files import nothing and say why
        bad = 'Order,Product,Quantity\nIMP-3,AXS-RA,1\nIMP-3,NOPE,1\n'
        wizard = self.env['axs.pos.order.import'].create({
            'file': base64.b64encode(bad.encode()).decode(), 'filename': 'bad.csv', 'session_id': session.id})
        with self.assertRaises(UserError) as error:
            wizard.action_import()
        self.assertIn('no product NOPE', str(error.exception))
        self.assertFalse(self.env['pos.order'].search([('pos_reference', '=', 'IMP-3')]))
        wizard = self.env['axs.pos.order.import'].create({
            'file': base64.b64encode(b'Product,Quantity\nAXS-RA,1\n').decode(), 'filename': 'x.csv', 'session_id': session.id})
        with self.assertRaises(UserError):
            wizard.action_import()
        # invoiced orders need a customer
        wizard = self.env['axs.pos.order.import'].create({
            'file': base64.b64encode(b'Order,Product,Quantity\nIMP-4,AXS-RA,1\n').decode(), 'filename': 'x.csv',
            'session_id': session.id, 'state': 'invoiced'})
        with self.assertRaises(UserError):
            wizard.action_import()
        # Excel files
        import openpyxl
        book = openpyxl.Workbook()
        sheet = book.active
        sheet.append(['Order', 'Customer', 'Product', 'Quantity'])
        sheet.append(['IMP-5', self.customer.name, 'AXS-RA', 1])
        buffer = io.BytesIO()
        book.save(buffer)
        wizard = self.env['axs.pos.order.import'].create({
            'file': base64.b64encode(buffer.getvalue()).decode(), 'filename': 'orders.xlsx', 'session_id': session.id,
            'state': 'invoiced'})
        order = self.env['pos.order'].browse(wizard.action_import()['domain'][0][2])
        self.assertTrue(order.account_move, "the imported order is invoiced")
        self.assertIn(order.state, ('invoiced', 'paid', 'done'))
        # draft orders stay unpaid
        wizard = self.env['axs.pos.order.import'].create({
            'file': base64.b64encode(b'Order,Product,Quantity\nIMP-6,AXS-RB,2\n').decode(), 'filename': 'x.csv',
            'session_id': session.id, 'state': 'draft'})
        order = self.env['pos.order'].browse(wizard.action_import()['domain'][0][2])
        self.assertEqual(order.state, 'draft')
        self.assertFalse(order.payment_ids)

    # ------------------------------------------------------------------ reports
    def test_reports(self):
        session = self.open_new_session()
        self._sync(self.create_ui_order_data([(self.product_a, 2), (self.product_b, 1)], customer=self.customer))
        self._sync(self.create_ui_order_data([(self.product_b, 4)]))
        today = fields.Date.context_today(self.env['pos.order'])
        Wizard = self.env['axs.pos.report.wizard']
        report_types = [key for key, _label in Wizard._fields['report_type'].selection]
        self.assertEqual(len(report_types), 10)
        for report_type in report_types:
            wizard = Wizard.create({'report_type': report_type, 'date_from': today, 'date_to': today,
                                    'config_ids': [(6, 0, self.config.ids)], 'session_ids': [(6, 0, session.ids)]})
            data = wizard._report_data()
            self.assertTrue(data['sections'], report_type)
            html = self.env['ir.actions.report']._render_qweb_html('axs_pos_retail.report_pos_analysis',
                                                                   wizard.ids)[0]
            self.assertIn(data['title'].encode(), html)
            action = wizard.action_export_xlsx()
            self.assertIn('/xlsx_file/', action['url'])
            self.assertTrue(binary_bytes(wizard.xlsx_file).startswith(b'PK'))
        top = Wizard.create({'report_type': 'top_products', 'date_from': today, 'date_to': today})
        rows = top._report_data()['sections'][1]['rows']
        self.assertEqual(rows[0][1], self.product_b.display_name, "product B sold 5 units")
        self.assertEqual(rows[0][2], 5)
        sales = Wizard.create({'report_type': 'salesperson', 'date_from': today, 'date_to': today,
                               'config_ids': [(6, 0, self.config.ids)]})
        section = sales._report_data()['sections'][0]
        self.assertEqual(section['totals'][1], 2)
        self.assertAlmostEqual(section['totals'][3], 2 * 30 + 20 * 5)
        z = Wizard.create({'report_type': 'z', 'date_from': today, 'date_to': today,
                           'session_ids': [(6, 0, session.ids)]})
        summary = dict((row[0], row[1]) for row in z._report_data()['sections'][0]['rows'])
        self.assertEqual(summary['Orders'], 2)
        self.assertAlmostEqual(summary['Sales (taxes incl.)'], 160)
        self.assertTrue(self.env['ir.actions.report']._render_qweb_pdf('axs_pos_retail.report_pos_analysis',
                                                                       z.ids)[0])
        with self.assertRaises(UserError):
            Wizard.create({'report_type': 'z', 'date_from': today, 'date_to': today - timedelta(days=1)})
        # a period without sales gives empty tables, not an error
        empty = Wizard.create({'report_type': 'payments', 'date_from': today - timedelta(days=400),
                               'date_to': today - timedelta(days=399)})
        self.assertEqual(empty._report_data()['sections'][0]['rows'], [])

    # ------------------------------------------------------------------ sessions
    def test_auto_close(self):
        session = self.open_new_session()
        self._sync(self.create_ui_order_data([(self.product_a, 1)]))
        session.start_at = fields.Datetime.now() - timedelta(days=1)
        self.config.axs_auto_close = True
        self.env['pos.config']._axs_cron_auto_close()
        self.assertEqual(session.state, 'closed')
        self.assertIn('Closed automatically', ' '.join(session.message_ids.mapped('body')))
        # sessions of today and of other points of sale stay open
        session = self.open_new_session()
        self.env['pos.config']._axs_cron_auto_close()
        self.assertEqual(session.state, 'opened')
