from odoo import _, api, fields, models
from odoo.exceptions import ValidationError


class AxsPosProductSet(models.Model):
    _name = 'axs.pos.product.set'
    _description = 'Point of Sale Product Set'
    _order = 'sequence, name, id'

    name = fields.Char(required=True, translate=True)
    sequence = fields.Integer(default=10)
    active = fields.Boolean(default=True)
    company_id = fields.Many2one('res.company', string='Company', default=lambda self: self.env.company)
    line_ids = fields.One2many('axs.pos.product.set.line', 'set_id', string='Products', copy=True)
    product_count = fields.Integer(compute='_compute_product_count', string='Products in Set')
    note = fields.Text(string='Description')

    @api.depends('line_ids')
    def _compute_product_count(self):
        for product_set in self:
            product_set.product_count = len(product_set.line_ids)


class AxsPosProductSetLine(models.Model):
    _name = 'axs.pos.product.set.line'
    _description = 'Point of Sale Product Set Line'
    _order = 'sequence, id'

    set_id = fields.Many2one('axs.pos.product.set', required=True, ondelete='cascade', index=True)
    sequence = fields.Integer(default=10)
    product_id = fields.Many2one('product.product', string='Product', required=True,
                                 domain=[('available_in_pos', '=', True)])
    qty = fields.Float(string='Quantity', default=1.0, required=True, digits='Product Unit of Measure')

    @api.constrains('qty')
    def _check_qty(self):
        if any(line.qty <= 0 for line in self):
            raise ValidationError(_("Quantities in a product set must be above zero."))


class AxsPosNotePreset(models.Model):
    _name = 'axs.pos.note.preset'
    _description = 'Point of Sale Order Note Preset'
    _order = 'sequence, name, id'

    name = fields.Char(string='Note', required=True, translate=True)
    sequence = fields.Integer(default=10)
    active = fields.Boolean(default=True)
