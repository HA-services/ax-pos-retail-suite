from odoo import api, fields, models

from .compat import binary_base64


class PosOrder(models.Model):
    _inherit = 'pos.order'

    axs_note = fields.Text(string='Order Note', help="Note chosen or typed by the cashier, printed on the receipt.")
    axs_signature = fields.Binary(string='Customer Signature', attachment=True, copy=False)
    axs_signed_by = fields.Char(string='Signed By', copy=False)
    axs_approval_log = fields.Text(string='Manager Approvals', copy=False,
                                   help="Actions approved with the manager PIN on this order.")

    @api.model
    def _order_fields(self, ui_order):
        """Odoo 16 and 17 build the order from these values (Odoo 18+ takes the order fields as they are)."""
        values = super()._order_fields(ui_order)
        for name in ('axs_note', 'axs_signature', 'axs_signed_by', 'axs_approval_log'):
            if ui_order.get(name):
                values[name] = ui_order[name]
        return values

    def _axs_receipt_lines(self):
        """Lines printed on the back-end receipt, without zero rounding lines."""
        self.ensure_one()
        return self.lines.filtered(lambda line: line.qty or line.price_subtotal_incl)


class PosOrderReceiptRetail(models.Model):
    """Odoo 20 builds receipts from server data (also used for reprints and e-mails): same values as the point of
    sale. These methods are not called on earlier versions."""
    _inherit = 'pos.order'

    def _axs_retail_receipt_data(self):
        self.ensure_one()
        config = self.config_id
        data = {'note': self.axs_note or False, 'signature': False, 'signed_by': self.axs_signed_by or False,
                'weight': False, 'volume': False}
        if config.axs_signature and config.axs_signature_receipt and self.axs_signature:
            data['signature'] = 'data:image/png;base64,%s' % binary_base64(self.axs_signature)
        Template = self.env['product.template']
        if config.axs_show_weight:
            weight = sum(line.product_id.weight * line.qty for line in self.lines)
            if weight:
                data['weight'] = '%s %s' % (round(weight, 3), Template._get_weight_uom_name_from_ir_config_parameter())
        if config.axs_show_volume:
            volume = sum(line.product_id.volume * line.qty for line in self.lines)
            if volume:
                data['volume'] = '%s %s' % (round(volume, 4), Template._get_volume_uom_name_from_ir_config_parameter())
        return data

    def _is_item_count_excluded_line(self, line):
        rounding = self.config_id.axs_rounding_product_id
        return super()._is_item_count_excluded_line(line) or (rounding and line.product_id == rounding)

    def _order_receipt_generate_line_data(self):
        lines = super()._order_receipt_generate_line_data()
        if self.config_id.axs_show_code:
            for line in lines:
                product = line.get('product_data') or {}
                code = product.get('default_code')
                name = product.get('display_name') or ''
                if code and not name.startswith('[%s]' % code):
                    product['display_name'] = '[%s] %s' % (code, name)
        return lines

    def order_receipt_generate_data(self, basic_receipt=False):
        data = super().order_receipt_generate_data(basic_receipt=basic_receipt)
        data.setdefault('extra_data', {})['axs_retail'] = self._axs_retail_receipt_data()
        return data
