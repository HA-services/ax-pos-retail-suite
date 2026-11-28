import hashlib
import hmac
import logging
import os
import time

from odoo import _, api, fields, models
from odoo.exceptions import AccessError, UserError, ValidationError

from .compat import check_read

_logger = logging.getLogger(__name__)

PIN_ATTEMPTS = 5          # wrong PINs allowed ...
PIN_WINDOW = 300          # ... within this many seconds, per point of sale and worker
_pin_failures = {}


def _hash_pin(pin, salt):
    return hashlib.pbkdf2_hmac('sha256', pin.encode(), salt, 100000).hex()


class PosConfig(models.Model):
    _inherit = 'pos.config'

    # ------------------------------------------------------------------ customers
    axs_default_partner_id = fields.Many2one(
        'res.partner', string='Default Walk-in Customer',
        help="Customer set on every new order, for example a walk-in customer. The cashier can still change it.")
    axs_customer_max_discount = fields.Boolean(
        string='Customer Discount Limits',
        help="Applies the maximum discount set on each customer (Point of Sale tab of the contact).")
    # ------------------------------------------------------------------ cart
    axs_line_discount = fields.Boolean(
        string='Fixed Line Discounts',
        help="Adds a Line Discount button: the cashier enters an amount taken off the selected line.")
    axs_clear_cart = fields.Boolean(string='Clear Cart Button', default=True)
    axs_clear_confirm = fields.Boolean(string='Confirm Before Clearing', default=True)
    axs_rounding = fields.Boolean(
        string='Order Rounding',
        help="Adds a Round button that rounds the order total with a rounding line.")
    axs_rounding_product_id = fields.Many2one(
        'product.product', string='Rounding Product', domain=[('sale_ok', '=', True)])
    axs_rounding_step = fields.Float(string='Round To', default=1.0, digits=(16, 2),
                                     help="The total is rounded to a multiple of this amount, for example 0.05, 1 or 50.")
    axs_rounding_method = fields.Selection(
        [('nearest', 'Nearest'), ('down', 'Down'), ('up', 'Up')],
        string='Order Rounding Method', default='down', required=True)
    axs_min_price = fields.Boolean(
        string='Minimum Sale Prices',
        help="Blocks payment when a product is sold below the minimum price set on the product.")
    axs_product_sets = fields.Boolean(
        string='Product Sets',
        help="Adds a Product Sets button that adds a predefined group of products in one step.")
    axs_product_set_ids = fields.Many2many(
        'axs.pos.product.set', 'axs_pos_config_product_set_rel', 'config_id', 'set_id',
        string='Available Sets', help="Leave empty to offer every product set.")
    axs_suggestions = fields.Boolean(
        string='Product Suggestions',
        help="When a product is added, offers the suggested products set on its product form.")
    axs_extra_barcodes = fields.Boolean(
        string='Extra Barcodes', default=True,
        help="Products can be scanned with any of the extra barcodes set on the product.")
    # ------------------------------------------------------------------ display
    axs_show_code = fields.Boolean(
        string='Internal Reference', default=True,
        help="Shows the internal reference of products on the product cards, in the cart and on receipts.")
    axs_show_weight = fields.Boolean(string='Total Weight', help="Shows the total weight of the order.")
    axs_show_volume = fields.Boolean(string='Total Volume', help="Shows the total volume of the order.")
    axs_list_view = fields.Boolean(
        string='Product List View',
        help="Adds a switch between the product grid and a compact product list.")
    axs_night_mode = fields.Boolean(
        string='Night Mode Switch', default=True,
        help="Adds a switch to a dark display. Each device remembers its choice.")
    axs_shortcuts = fields.Boolean(string='Keyboard Shortcuts', default=True)
    # ------------------------------------------------------------------ order notes and signature
    axs_note_presets = fields.Boolean(
        string='Order Notes',
        help="Adds an Order Note button with your note presets. The note is printed on the receipt.")
    axs_signature = fields.Boolean(
        string='Customer Signature',
        help="Adds a Signature button on the payment screen. The signature is saved on the order.")
    axs_signature_required = fields.Boolean(
        string='Signature Required for Invoices',
        help="Invoiced orders cannot be validated without a signature.")
    axs_signature_receipt = fields.Boolean(string='Signature on Receipt', default=True)
    # ------------------------------------------------------------------ manager approval
    axs_manager_pin_hash = fields.Char(copy=False, groups='point_of_sale.group_pos_manager')
    axs_manager_pin = fields.Char(
        string='Manager PIN', compute='_compute_axs_manager_pin', inverse='_inverse_axs_manager_pin',
        groups='point_of_sale.group_pos_manager',
        help="PIN a manager types to approve an action. Only a protected fingerprint of it is stored.")
    axs_manager_pin_set = fields.Boolean(compute='_compute_axs_manager_pin', string='PIN Set')
    axs_approve_limits = fields.Boolean(
        string='Approve Limit Overrides',
        help="A manager can approve a price below the minimum or a discount above the customer limit.")
    axs_approve_clear = fields.Boolean(string='Approve Clearing the Cart')
    axs_approve_refund = fields.Boolean(string='Approve Refunds')
    # ------------------------------------------------------------------ documents and payments
    axs_purchase = fields.Boolean(
        string='Create Purchase Orders',
        help="Adds a button that turns the cart into a request for quotation for the selected vendor.")
    axs_purchase_confirm = fields.Boolean(string='Confirm Purchase Orders')
    axs_advance_payment = fields.Boolean(
        string='Customer Advance Payments',
        help="Adds an Advance Payment button: the cashier records a payment of the customer in a journal.")
    axs_advance_journal_ids = fields.Many2many(
        'account.journal', 'axs_pos_config_advance_journal_rel', 'config_id', 'journal_id',
        string='Advance Payment Journals', domain=[('type', 'in', ('bank', 'cash'))])
    axs_whatsapp = fields.Boolean(
        string='Send Receipts by WhatsApp',
        help="Adds a WhatsApp button on the receipt screen that opens a message with the receipt summary.")
    axs_whatsapp_message = fields.Text(
        string='WhatsApp Message', translate=True,
        default="Hello {customer}, thank you for your purchase at {company}.\n"
                "Order {order}: {total}.")
    axs_block_expired = fields.Boolean(
        string='Block Expired Lots',
        help="Lots or serial numbers past their expiration date cannot be sold. Needs expiration dates on lots.")
    # ------------------------------------------------------------------ sessions
    axs_auto_close = fields.Boolean(
        string='Close Sessions Automatically',
        help="Every night, sessions opened on an earlier day are closed and posted. Counted cash is taken as "
             "expected. Sessions with unpaid orders are left open.")

    # ------------------------------------------------------------------ PIN
    @api.depends('axs_manager_pin_hash')
    def _compute_axs_manager_pin(self):
        for config in self:
            config.axs_manager_pin = False
            config.axs_manager_pin_set = bool(config.sudo().axs_manager_pin_hash)

    def _inverse_axs_manager_pin(self):
        for config in self:
            pin = (config.axs_manager_pin or '').strip()
            if not pin:
                continue
            if not pin.isdigit() or not 4 <= len(pin) <= 12:
                raise ValidationError(_("The manager PIN must have 4 to 12 digits."))
            salt = os.urandom(16)
            config.sudo().axs_manager_pin_hash = '%s$%s' % (salt.hex(), _hash_pin(pin, salt))

    def axs_clear_manager_pin(self):
        self.ensure_one()
        if not self.env.user.has_group('point_of_sale.group_pos_manager'):
            raise AccessError(_("Only point of sale managers can remove the PIN."))
        self.sudo().axs_manager_pin_hash = False

    def axs_check_manager_pin(self, pin, reason=''):
        """Check a manager PIN typed in the point of sale.

        :returns: ``{'ok': bool, 'message': str}``
        """
        self.ensure_one()
        check_read(self)
        stored = self.sudo().axs_manager_pin_hash
        if not stored:
            return {'ok': False, 'message': _("No manager PIN is set for this point of sale.")}
        now = time.time()
        failures = [t for t in _pin_failures.get(self.id, []) if now - t < PIN_WINDOW]
        if len(failures) >= PIN_ATTEMPTS:
            return {'ok': False, 'message': _("Too many wrong PINs. Try again in a few minutes.")}
        salt, digest = stored.split('$')
        if hmac.compare_digest(_hash_pin(str(pin or ''), bytes.fromhex(salt)), digest):
            _pin_failures.pop(self.id, None)
            _logger.info("Manager approval on %s by %s: %s", self.name, self.env.user.login, reason)
            return {'ok': True, 'message': ''}
        failures.append(now)
        _pin_failures[self.id] = failures
        return {'ok': False, 'message': _("Wrong PIN.")}

    # ------------------------------------------------------------------ checks
    @api.constrains('axs_rounding', 'axs_rounding_step', 'axs_rounding_product_id', 'axs_advance_payment',
                    'axs_advance_journal_ids', 'axs_default_partner_id')
    def _check_axs_retail(self):
        for config in self:
            if config.axs_rounding and config.axs_rounding_step <= 0:
                raise ValidationError(_("The rounding amount must be above zero."))
            if config.axs_rounding_product_id and config.axs_rounding_product_id in (
                    config.axs_discount_product_id | config.axs_coupon_product_id):
                raise ValidationError(_("Use a separate product for rounding."))
            if config.axs_advance_payment and not config.axs_advance_journal_ids:
                raise ValidationError(_("Choose at least one journal for advance payments."))
            wrong = config.axs_advance_journal_ids.filtered(lambda j: j.company_id != config.company_id)
            if wrong:
                raise ValidationError(_("Advance payment journals must belong to the company of the point of sale."))

    def get_limited_partners_loading(self, *args, **kwargs):
        """The point of sale loads a limited set of customers: make sure the default customer is in it."""
        result = super().get_limited_partners_loading(*args, **kwargs)
        offset = args[0] if args else kwargs.get('offset', 0)
        partner = self.axs_default_partner_id
        if partner and not offset and all(row[0] != partner.id for row in result):
            result = list(result) + [(partner.id,)]
        return result

    def _axs_special_products(self):
        configs = self.search([])
        return super()._axs_special_products() | configs.mapped('axs_rounding_product_id')

    def open_ui(self):
        for config in self:
            if config.axs_rounding and not config.axs_rounding_product_id:
                raise UserError(_("Choose a rounding product in the settings of %s.", config.name))
        return super().open_ui()

    # ------------------------------------------------------------------ data for the point of sale
    def _axs_product_sets(self):
        self.ensure_one()
        sets = self.axs_product_set_ids or self.env['axs.pos.product.set'].search([])
        return sets.filtered(lambda s: s.active and (not s.company_id or s.company_id == self.company_id))

    def axs_retail_data(self):
        """Everything the retail features need in the point of sale, in one call."""
        self.ensure_one()
        check_read(self)
        data = {'sets': [], 'notes': [], 'min_prices': {}, 'suggestions': {}, 'barcodes': {},
                'weights': {}, 'volumes': {}, 'partner_limits': {}, 'journals': [], 'has_pin': False}
        Product = self.env['product.product']
        if self.axs_product_sets:
            data['sets'] = [{
                'id': s.id, 'name': s.name,
                'lines': [{'product_id': l.product_id.id, 'qty': l.qty} for l in s.line_ids if l.product_id],
            } for s in self._axs_product_sets()]
        if self.axs_note_presets:
            data['notes'] = [{'id': n.id, 'name': n.name} for n in self.env['axs.pos.note.preset'].search([])]
        pos_domain = [('available_in_pos', '=', True)]
        if self.axs_min_price:
            for row in Product.search_read(pos_domain + [('axs_min_price', '>', 0)], ['axs_min_price']):
                data['min_prices'][row['id']] = row['axs_min_price']
        if self.axs_suggestions:
            for product in Product.search(pos_domain + [('axs_suggested_product_ids', '!=', False)]):
                ids = product.axs_suggested_product_ids.filtered('available_in_pos').ids
                if ids:
                    data['suggestions'][product.id] = ids
        if self.axs_extra_barcodes:
            Barcode = self.env['axs.product.barcode']
            for row in Barcode.search_read([('product_id.available_in_pos', '=', True)], ['name', 'product_id']):
                data['barcodes'][row['name']] = row['product_id'][0]
        if self.axs_show_weight:
            for row in Product.search_read(pos_domain + [('weight', '>', 0)], ['weight']):
                data['weights'][row['id']] = row['weight']
        if self.axs_show_volume:
            for row in Product.search_read(pos_domain + [('volume', '>', 0)], ['volume']):
                data['volumes'][row['id']] = row['volume']
        if self.axs_customer_max_discount:
            for row in self.env['res.partner'].search_read([('axs_pos_max_discount', '>', 0)],
                                                           ['axs_pos_max_discount']):
                data['partner_limits'][row['id']] = row['axs_pos_max_discount']
        if self.axs_advance_payment:
            data['journals'] = [{'id': j.id, 'name': j.name} for j in self.axs_advance_journal_ids]
        data['has_pin'] = bool(self.sudo().axs_manager_pin_hash)
        data['weight_uom'] = self.env['product.template']._get_weight_uom_name_from_ir_config_parameter()
        data['volume_uom'] = self.env['product.template']._get_volume_uom_name_from_ir_config_parameter()
        return data

    def axs_partner_limit(self, partner_id):
        """Maximum discount of a customer created or loaded after the point of sale started."""
        self.ensure_one()
        check_read(self)
        partner = self.env['res.partner'].browse(partner_id).exists()
        return partner.axs_pos_max_discount if partner else 0.0

    # ------------------------------------------------------------------ purchase orders
    def axs_create_purchase_order(self, payload):
        """Create a request for quotation (or a confirmed purchase order) from the cart.

        :param dict payload: ``partner_id`` and ``lines``, a list of ``{product_id, qty}``
        :returns: ``{id, name, state}``
        """
        self.ensure_one()
        check_read(self)
        if not self.axs_purchase:
            raise UserError(_("Purchase orders are not enabled on this point of sale."))
        partner = self.env['res.partner'].browse(payload.get('partner_id') or 0).exists()
        if not partner:
            raise UserError(_("Select the vendor before creating a purchase order."))
        lines = [line for line in payload.get('lines') or [] if line.get('qty', 0) > 0]
        if not lines:
            raise UserError(_("Add products with a positive quantity."))
        products = self.env['product.product'].browse({line['product_id'] for line in lines}).exists()
        unpurchasable = products.filtered(lambda p: not p.purchase_ok)
        if unpurchasable:
            raise UserError(_("These products cannot be purchased: %s", ", ".join(unpurchasable.mapped('display_name'))))
        if len(products) != len({line['product_id'] for line in lines}):
            raise UserError(_("Some products of the order no longer exist."))
        # Point of sale users are not necessarily purchase users: the order is created on their behalf.
        order = self.env['purchase.order'].sudo().with_company(self.company_id).create({
            'partner_id': partner.id,
            'company_id': self.company_id.id,
            'origin': self.name,
            'user_id': self.env.uid,
            'order_line': [(0, 0, {'product_id': line['product_id'], 'product_qty': line['qty']}) for line in lines],
        })
        if self.axs_purchase_confirm:
            order.button_confirm()
        order.message_post(body=_("Created from the point of sale %s.", self.name))
        return {'id': order.id, 'name': order.name, 'state': order.state}

    # ------------------------------------------------------------------ advance payments
    def axs_register_advance(self, payload):
        """Record a customer payment received at the point of sale.

        :param dict payload: ``partner_id``, ``journal_id``, ``amount`` and ``memo``
        :returns: ``{id, name, amount}`` of the posted payment
        """
        self.ensure_one()
        check_read(self)
        if not self.axs_advance_payment:
            raise UserError(_("Advance payments are not enabled on this point of sale."))
        partner = self.env['res.partner'].browse(payload.get('partner_id') or 0).exists()
        if not partner:
            raise UserError(_("Select the customer who pays."))
        journal = self.axs_advance_journal_ids.filtered(lambda j: j.id == payload.get('journal_id'))
        if not journal:
            raise UserError(_("This journal cannot be used for advance payments here."))
        try:
            amount = float(payload.get('amount') or 0)
        except (TypeError, ValueError):
            amount = 0
        if amount <= 0:
            raise UserError(_("The amount must be above zero."))
        Payment = self.env['account.payment']
        memo_field = 'memo' if 'memo' in Payment._fields else 'ref'
        memo = (payload.get('memo') or '').strip() or _("Advance payment at %s", self.name)
        payment = Payment.sudo().with_company(self.company_id).create({
            'payment_type': 'inbound',
            'partner_type': 'customer',
            'partner_id': partner.commercial_partner_id.id,
            'amount': amount,
            'journal_id': journal.id,
            'currency_id': (journal.currency_id or self.company_id.currency_id).id,
            memo_field: memo,
        })
        payment.action_post()
        payment.message_post(body=_("Received at the point of sale %(pos)s by %(user)s.",
                                    pos=self.name, user=self.env.user.name))
        return {'id': payment.id, 'name': payment.name, 'amount': payment.amount}

    # ------------------------------------------------------------------ expired lots
    def axs_check_lots(self, lots):
        """Lots of ``lots`` (``[[product_id, lot_name], ...]``) that are past their expiration date."""
        self.ensure_one()
        check_read(self)
        Lot = self.env['stock.lot']
        if not self.axs_block_expired or 'expiration_date' not in Lot._fields or not lots:
            return []
        now = fields.Datetime.now()
        expired = []
        for product_id, name in lots:
            lot = Lot.search([('product_id', '=', product_id), ('name', '=', name),
                              ('company_id', 'in', [False, self.company_id.id])], limit=1)
            if lot and lot.expiration_date and lot.expiration_date <= now:
                expired.append(_("%(product)s, lot %(lot)s, expired on %(date)s", product=lot.product_id.display_name,
                                 lot=lot.name, date=fields.Date.to_string(lot.expiration_date.date())))
        return expired

    # ------------------------------------------------------------------ automatic closing
    @api.model
    def _axs_cron_auto_close(self):
        today = fields.Datetime.to_datetime(fields.Date.context_today(self))
        sessions = self.env['pos.session'].search([
            ('config_id.axs_auto_close', '=', True),
            ('state', 'in', ('opened', 'closing_control')),
            ('start_at', '<', today),
        ])
        for session in sessions:
            session._axs_auto_close()
        return True
