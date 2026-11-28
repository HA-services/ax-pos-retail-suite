"""Small helpers for API differences between Odoo 16 and Odoo 20."""


def check_read(records):
    """Raise if the current user cannot read ``records`` (access rights and record rules)."""
    if hasattr(records, 'check_access'):  # Odoo 18+
        records.check_access('read')
    else:
        records.check_access_rights('read')
        records.check_access_rule('read')


def storable_domain(env):
    """Domain of the products whose stock is tracked."""
    fields = env['product.product']._fields
    if 'is_storable' in fields:  # Odoo 18+
        return [('is_storable', '=', True)]
    return [('detailed_type', '=', 'product')]


def binary_bytes(value):
    """Raw content of a binary field value. Odoo 20 gives the content itself, earlier versions base64."""
    if not value:
        return b''
    if hasattr(value, 'content'):  # Odoo 20 BinaryValue
        return value.content
    import base64
    return base64.b64decode(value)


def binary_base64(value):
    """A binary field value as a base64 string."""
    if not value:
        return ''
    if hasattr(value, 'to_base64'):  # Odoo 20 BinaryValue
        return value.to_base64()
    return value.decode() if isinstance(value, bytes) else value
