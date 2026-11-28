import csv
import io
from collections import OrderedDict

from odoo import _, fields, models
from odoo.exceptions import UserError

from ..models.compat import binary_bytes

COLUMNS = ['order', 'date', 'customer', 'product', 'quantity', 'price', 'discount', 'payment_method', 'note']
REQUIRED = ['order', 'product', 'quantity']
ALIASES = {
    'order': ['order', 'order reference', 'reference', 'order_ref'],
    'date': ['date', 'order date'],
    'customer': ['customer', 'partner'],
    'product': ['product', 'product reference', 'barcode', 'internal reference'],
    'quantity': ['quantity', 'qty'],
    'price': ['price', 'unit price', 'price_unit'],
    'discount': ['discount', 'discount (%)'],
    'payment_method': ['payment method', 'payment_method', 'payment'],
    'note': ['note', 'order note'],
}
MAX_ROWS = 20000


class AxsPosOrderImport(models.TransientModel):
    _name = 'axs.pos.order.import'
    _description = 'Import Point of Sale Orders'

    file = fields.Binary(string='File', required=True)
    filename = fields.Char(string='File Name')
    session_id = fields.Many2one(
        'pos.session', string='Session', required=True, domain=[('state', '=', 'opened')],
        help="Open session the orders are added to.")
    state = fields.Selection(
        [('paid', 'Paid'), ('invoiced', 'Paid and invoiced'), ('draft', 'Not paid (draft)')],
        string='Import As', default='paid', required=True,
        help="Paid orders are paid in full with the payment method of the file (or the first payment method of "
             "the session). Invoiced orders need a customer.")
    result = fields.Text(readonly=True)

    # ------------------------------------------------------------------ reading
    def _read_rows(self):
        """Rows of the file as dictionaries keyed by the names of COLUMNS."""
        content = binary_bytes(self.file)
        name = (self.filename or '').lower()
        if name.endswith('.xlsx'):
            try:
                import openpyxl
            except ImportError:
                raise UserError(_("Reading Excel files needs the openpyxl library. Use a CSV file instead."))
            try:
                sheet = openpyxl.load_workbook(io.BytesIO(content), read_only=True, data_only=True).worksheets[0]
            except Exception:
                raise UserError(_("This file is not a valid Excel file."))
            rows = [[cell for cell in row] for row in sheet.iter_rows(values_only=True)]
        elif name.endswith('.csv') or not name:
            text = content.decode('utf-8-sig', errors='replace')
            try:
                dialect = csv.Sniffer().sniff(text[:4096], delimiters=',;\t')
            except csv.Error:
                dialect = csv.excel
            rows = list(csv.reader(io.StringIO(text), dialect))
        else:
            raise UserError(_("Use a .csv or .xlsx file."))
        rows = [row for row in rows if any(cell not in (None, '') for cell in row)]
        if not rows:
            raise UserError(_("The file is empty."))
        header = [str(cell or '').strip().lower() for cell in rows[0]]
        index = {}
        for key, names in ALIASES.items():
            for position, title in enumerate(header):
                if title in names:
                    index[key] = position
                    break
        missing = [key for key in REQUIRED if key not in index]
        if missing:
            raise UserError(_("Missing columns: %s. The first row must hold the column titles.", ", ".join(missing)))
        if len(rows) - 1 > MAX_ROWS:
            raise UserError(_("Import at most %s lines at a time.", MAX_ROWS))
        result = []
        for number, row in enumerate(rows[1:], start=2):
            values = {key: (row[pos] if pos < len(row) else None) for key, pos in index.items()}
            values['row'] = number
            result.append(values)
        return result

    # ------------------------------------------------------------------ lookups
    @staticmethod
    def _text(value):
        if value is None:
            return ''
        if isinstance(value, float) and value.is_integer():
            value = int(value)
        return str(value).strip()

    @staticmethod
    def _number(value, default=0.0):
        if value in (None, ''):
            return default
        if isinstance(value, (int, float)):
            return float(value)
        return float(str(value).replace(' ', '').replace(',', '.'))

    def _find_product(self, value, cache):
        key = self._text(value)
        if key not in cache:
            Product = self.env['product.product']
            product = (Product.search([('default_code', '=', key)], limit=1)
                       or Product.search([('barcode', '=', key)], limit=1)
                       or self.env['axs.product.barcode'].search([('name', '=', key)], limit=1).product_id
                       or Product.search([('name', '=ilike', key)], limit=1))
            cache[key] = product
        return cache[key]

    def _find_partner(self, value, cache):
        key = self._text(value)
        if not key:
            return self.env['res.partner']
        if key not in cache:
            Partner = self.env['res.partner']
            cache[key] = (Partner.search([('ref', '=', key)], limit=1)
                          or Partner.search([('email', '=ilike', key)], limit=1)
                          or Partner.search([('name', '=ilike', key)], limit=1))
        return cache[key]

    def _find_payment_method(self, value):
        session = self.session_id
        methods = session.payment_method_ids
        key = self._text(value).lower()
        if not key:
            return methods.filtered(lambda m: m.type == 'cash')[:1] or methods[:1]
        return methods.filtered(lambda m: m.name.lower() == key)[:1]

    @staticmethod
    def _date(value):
        if value in (None, ''):
            return fields.Datetime.now()
        if hasattr(value, 'year'):
            return fields.Datetime.to_datetime(value)
        text = str(value).strip()
        for parse in (fields.Datetime.to_datetime, lambda v: fields.Datetime.to_datetime(fields.Date.to_date(v))):
            try:
                result = parse(text)
                if result:
                    return result
            except (ValueError, TypeError):
                continue
        raise ValueError(text)

    # ------------------------------------------------------------------ import
    def action_import(self):
        self.ensure_one()
        if self.session_id.state != 'opened':
            raise UserError(_("Choose an open session."))
        rows = self._read_rows()
        errors = []
        orders = OrderedDict()
        products, partners = {}, {}
        for row in rows:
            ref = self._text(row.get('order'))
            if not ref:
                errors.append(_("Row %s: the order reference is empty.", row['row']))
                continue
            product = self._find_product(row.get('product'), products)
            if not product:
                errors.append(_("Row %(row)s: no product %(product)s.", row=row['row'],
                                product=self._text(row.get('product'))))
                continue
            try:
                qty = self._number(row.get('quantity'))
                price = self._number(row.get('price'), default=None)
                discount = self._number(row.get('discount'))
            except ValueError:
                errors.append(_("Row %s: quantity, price and discount must be numbers.", row['row']))
                continue
            if not qty:
                errors.append(_("Row %s: the quantity is zero.", row['row']))
                continue
            if not 0 <= discount <= 100:
                errors.append(_("Row %s: the discount must be between 0 and 100.", row['row']))
                continue
            order = orders.setdefault(ref, {'rows': [], 'lines': [], 'first': row})
            order['rows'].append(row['row'])
            order['lines'].append({'product': product, 'qty': qty, 'price': price, 'discount': discount})
            if self._text(row.get('customer')) and 'partner' not in order:
                partner = self._find_partner(row.get('customer'), partners)
                if not partner:
                    errors.append(_("Row %(row)s: no customer %(name)s.", row=row['row'],
                                    name=self._text(row.get('customer'))))
                order['partner'] = partner
            if self._text(row.get('note')):
                order['note'] = self._text(row.get('note'))
        prepared = []
        for ref, order in orders.items():
            first = order['first']
            try:
                order['date'] = self._date(first.get('date'))
            except ValueError:
                errors.append(_("Row %s: the date is not valid. Use YYYY-MM-DD or YYYY-MM-DD HH:MM:SS.", first['row']))
                continue
            method = self._find_payment_method(first.get('payment_method'))
            if self.state != 'draft' and not method:
                errors.append(_("Row %(row)s: the session has no payment method %(name)s.", row=first['row'],
                                name=self._text(first.get('payment_method'))))
                continue
            order['method'] = method
            if self.state == 'invoiced' and not order.get('partner'):
                errors.append(_("Order %s: invoiced orders need a customer.", ref))
                continue
            prepared.append((ref, order))
        if errors:
            raise UserError(_("Nothing was imported. Fix these lines and try again:\n%s", "\n".join(errors[:50])))
        created = self.env['pos.order']
        for ref, order in prepared:
            created |= self._create_order(ref, order)
        self.result = _("%(count)s orders imported: %(names)s", count=len(created),
                        names=", ".join(created.mapped('name')))
        return {
            'type': 'ir.actions.act_window',
            'name': _("Imported Orders"),
            'res_model': 'pos.order',
            'view_mode': 'tree,form',
            'domain': [('id', 'in', created.ids)],
        }

    def _create_order(self, ref, values):
        session = self.session_id
        config = session.config_id
        partner = values.get('partner') or self.env['res.partner']
        fiscal_position = partner.property_account_position_id if partner else config.default_fiscal_position_id
        pricelist = config.pricelist_id
        currency = session.currency_id
        lines = []
        for line in values['lines']:
            product = line['product']
            price = line['price']
            if price is None:
                price = pricelist._get_product_price(product, line['qty']) if pricelist else product.lst_price
            taxes = product.taxes_id.filtered(lambda t: t.company_id == session.company_id)
            if fiscal_position:
                taxes = fiscal_position.map_tax(taxes)
            net = price * (1 - line['discount'] / 100.0)
            amounts = taxes.compute_all(net, currency, line['qty'], product=product, partner=partner or None)
            lines.append((0, 0, {
                'product_id': product.id,
                'full_product_name': product.display_name,
                'qty': line['qty'],
                'price_unit': price,
                'discount': line['discount'],
                'tax_ids': [(6, 0, taxes.ids)],
                'price_subtotal': amounts['total_excluded'],
                'price_subtotal_incl': amounts['total_included'],
            }))
        total = sum(line[2]['price_subtotal_incl'] for line in lines)
        untaxed = sum(line[2]['price_subtotal'] for line in lines)
        vals = {
            'session_id': session.id,
            'company_id': session.company_id.id,
            'partner_id': partner.id or False,
            'pricelist_id': pricelist.id,
            'fiscal_position_id': fiscal_position.id or False,
            'date_order': values['date'],
            'lines': lines,
            'amount_tax': currency.round(total - untaxed),
            'amount_total': currency.round(total),
            'amount_paid': 0.0,
            'amount_return': 0.0,
            'to_invoice': self.state == 'invoiced',
            'axs_note': values.get('note') or False,
        }
        if 'pos_reference' in self.env['pos.order']._fields:
            vals['pos_reference'] = ref
        order = self.env['pos.order'].with_company(session.company_id).create(vals)
        order.message_post(body=_("Imported from %(file)s (rows %(rows)s).", file=self.filename or _("a file"),
                                  rows=", ".join(map(str, values['rows']))))
        # let Odoo compute the totals the way it does for orders of the point of sale (tax rounding included)
        order._onchange_amount_all()
        if self.state == 'draft':
            return order
        order.add_payment({
            'pos_order_id': order.id,
            'amount': order.amount_total,
            'payment_method_id': values['method'].id,
            'name': _('Import'),
            'session_id': session.id,
        })
        if hasattr(order, '_process_saved_order'):  # Odoo 17+
            order._process_saved_order(False)
        else:
            order.action_pos_order_paid()
            order._create_order_picking()
            order._compute_total_cost_in_real_time()
            if order.to_invoice and order.state == 'paid':
                order._generate_pos_order_invoice()
        return order
