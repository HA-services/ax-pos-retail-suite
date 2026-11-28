/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { Component } from "@odoo/owl";
import { usePos } from "@point_of_sale/app/store/pos_hook";
import { ProductScreen } from "@point_of_sale/app/screens/product_screen/product_screen";
import { ProductCard } from "@point_of_sale/app/generic_components/product_card/product_card";
import { PaymentScreen } from "@point_of_sale/app/screens/payment_screen/payment_screen";
import { ReceiptScreen } from "@point_of_sale/app/screens/receipt_screen/receipt_screen";
import { TicketScreen } from "@point_of_sale/app/screens/ticket_screen/ticket_screen";
import { TextInputPopup } from "@point_of_sale/app/utils/input_popups/text_input_popup";
import { fillMessage, whatsappUrl } from "@axs_pos_retail/retail_core";

/** One control button of the product screen; each subclass names its action. */
class AxsRetailButton extends Component {
    static template = "axs_pos_retail.RetailButton";
    setup() {
        this.pos = usePos();
    }
    get info() {
        return this.constructor.info;
    }
    get disabled() {
        return this.info.needsLines && this.pos.get_order()?.is_empty();
    }
    async click() {
        await this.pos[this.info.action]();
    }
}

const BUTTONS = [
    ["axs_line_discount", "axsLineDiscount", _t("Line Discount"), "fa-tag", "axs-line-discount-button"],
    ["axs_rounding", "axsRound", _t("Round Total"), "fa-adjust", "axs-round-button"],
    ["axs_product_sets", "axsChooseSet", _t("Product Sets"), "fa-cubes", "axs-sets-button"],
    ["axs_note_presets", "axsOrderNote", _t("Order Note"), "fa-comment-o", "axs-note-button"],
    ["axs_purchase", "axsCreatePurchase", _t("Purchase Order"), "fa-truck", "axs-purchase-button", true],
    ["axs_advance_payment", "axsAdvancePayment", _t("Advance Payment"), "fa-money", "axs-advance-button"],
    ["axs_clear_cart", "axsClearCart", _t("Clear Cart"), "fa-eraser", "axs-clear-button", true],
    ["axs_list_view", "axsToggleList", _t("List / Grid"), "fa-list", "axs-list-button"],
    ["axs_night_mode", "axsToggleNight", _t("Night Mode"), "fa-moon-o", "axs-night-button"],
    ["axs_shortcuts", "axsShowShortcuts", _t("Shortcuts"), "fa-keyboard-o", "axs-shortcuts-button"],
];
for (const [field, action, label, icon, cls, needsLines] of BUTTONS) {
    // the point of sale keys control buttons by class name: each button needs its own name
    const name = `AxsRetailButton_${action}`;
    const Button = {
        [name]: class extends AxsRetailButton {
            static info = { action, label, icon, cls, needsLines: Boolean(needsLines) };
        },
    }[name];
    ProductScreen.addControlButton({
        component: Button,
        condition: function () {
            if (field === "axs_rounding") {
                return this.pos.config.axs_rounding && this.pos.config.axs_rounding_product_id;
            }
            return this.pos.config[field];
        },
    });
}

patch(ProductScreen.prototype, {
    async _barcodeProductAction(code) {
        const product = this.pos.axsProductOfBarcode(code.base_code || code.code);
        if (product) {
            await this.pos.get_order().add_product(product, {});
            this.numberBuffer.reset();
            return;
        }
        return super._barcodeProductAction(...arguments);
    },
});

ProductCard.props = { ...ProductCard.props, axsCode: { type: String, optional: true } };

patch(PaymentScreen.prototype, {
    async _isOrderValid(isForceValidate) {
        const order = this.currentOrder;
        const config = this.pos.config;
        if (config.axs_signature && config.axs_signature_required && order.is_to_invoice() && !order.axs_signature) {
            this.pos.axsAlert(_t("Signature needed"), _t("Invoiced orders need the signature of the customer."));
            return false;
        }
        return super._isOrderValid(...arguments);
    },
});

patch(ReceiptScreen.prototype, {
    async axsSendWhatsapp() {
        const order = this.currentOrder;
        const partner = order.get_partner();
        let phone = partner?.mobile || partner?.phone || "";
        if (!phone) {
            phone = await this.pos.axsPopup(TextInputPopup, {
                title: _t("WhatsApp number"),
                placeholder: _t("International format, for example +971501234567"),
            });
            if (!phone) {
                return;
            }
        }
        const text = fillMessage(this.pos.config.axs_whatsapp_message, {
            customer: partner?.name || _t("customer"),
            company: this.pos.company.name,
            order: order.name,
            total: this.env.utils.formatCurrency(order.get_total_with_tax()),
        });
        window.open(whatsappUrl(phone, text), "_blank", "noopener");
    },
});

patch(TicketScreen.prototype, {
    async onDoRefund() {
        if (this.pos.config.axs_approve_refund && !(await this.pos.axsAskManager(_t("Refund")))) {
            return;
        }
        return super.onDoRefund(...arguments);
    },
});
