from odoo import _, api, fields, models
from odoo.exceptions import ValidationError


class ProductTemplate(models.Model):
    _inherit = 'product.template'

    axs_min_price = fields.Float(
        string='Minimum Sale Price', digits='Product Price',
        help="The point of sale refuses a lower unit price unless a manager approves it. 0 means no minimum.")
    axs_suggested_product_ids = fields.Many2many(
        'product.product', 'axs_product_suggestion_rel', 'template_id', 'product_id',
        string='Suggested in Point of Sale',
        help="Offered to the cashier when this product is added to an order.")
    axs_barcode_ids = fields.One2many('axs.product.barcode', 'product_tmpl_id', string='Extra Barcodes')

    @api.constrains('axs_min_price')
    def _check_axs_min_price(self):
        if any(template.axs_min_price < 0 for template in self):
            raise ValidationError(_("The minimum sale price cannot be negative."))


class ProductProduct(models.Model):
    _inherit = 'product.product'

    axs_barcode_ids = fields.One2many('axs.product.barcode', 'product_id', string='Extra Barcodes')


class AxsProductBarcode(models.Model):
    _name = 'axs.product.barcode'
    _description = 'Extra Product Barcode'
    _order = 'id'

    name = fields.Char(string='Barcode', required=True, index=True)
    product_tmpl_id = fields.Many2one('product.template', string='Product Template', ondelete='cascade', index=True)
    product_id = fields.Many2one(
        'product.product', string='Variant', required=True, ondelete='cascade', index=True,
        domain="[('product_tmpl_id', '=', product_tmpl_id)]")

    _name_uniq = models.Constraint(
        'unique(name)',
        'This barcode is already used by another product.',
    )

    @api.constrains('name')
    def _check_not_main_barcode(self):
        for barcode in self:
            other = self.env['product.product'].search([('barcode', '=', barcode.name)], limit=1)
            if other:
                raise ValidationError(_("The barcode %(code)s is already the main barcode of %(product)s.",
                                        code=barcode.name, product=other.display_name))

    @api.model_create_multi
    def create(self, vals_list):
        for vals in vals_list:
            if vals.get('name'):
                vals['name'] = vals['name'].strip()
            if not vals.get('product_id') and vals.get('product_tmpl_id'):
                variants = self.env['product.template'].browse(vals['product_tmpl_id']).product_variant_ids
                if len(variants) == 1:
                    vals['product_id'] = variants.id
            if vals.get('product_id') and not vals.get('product_tmpl_id'):
                vals['product_tmpl_id'] = self.env['product.product'].browse(vals['product_id']).product_tmpl_id.id
        return super().create(vals_list)

    @api.onchange('product_tmpl_id')
    def _onchange_product_tmpl_id(self):
        if self.product_tmpl_id and not self.product_id and len(self.product_tmpl_id.product_variant_ids) == 1:
            self.product_id = self.product_tmpl_id.product_variant_ids
