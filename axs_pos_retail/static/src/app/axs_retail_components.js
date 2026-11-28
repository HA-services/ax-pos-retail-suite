/** @odoo-module */
import PosComponent from "point_of_sale.PosComponent";
import AbstractAwaitablePopup from "point_of_sale.AbstractAwaitablePopup";
import ProductScreen from "point_of_sale.ProductScreen";
import PaymentScreen from "point_of_sale.PaymentScreen";
import ReceiptScreen from "point_of_sale.ReceiptScreen";
import TicketScreen from "point_of_sale.TicketScreen";
import Registries from "point_of_sale.Registries";
import { fillMessage, whatsappUrl, SignaturePad } from "@axs_pos_retail/retail_core";
import core from "web.core";

const { onMounted, onWillUnmount, useRef, useState } = owl;
const _t = core._t;

/** One control button of the product screen; each subclass names its action. */
class AxsRetailButton extends PosComponent {
    get info() {
        return this.constructor.info;
    }
    get disabled() {
        const order = this.env.pos.get_order();
        return this.info.needsLines && (!order || order.is_empty());
    }
    async onClick() {
        if (!this.disabled) {
            await this.env.pos[this.info.action]();
        }
    }
}
AxsRetailButton.template = "axs_pos_retail.RetailButton";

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
    // components are registered and keyed by class name: each button needs its own name
    const name = `AxsRetailButton_${action}`;
    const Button = { [name]: class extends AxsRetailButton {} }[name];
    Button.info = { action, label, icon, cls, needsLines: Boolean(needsLines) };
    Registries.Component.add(Button);
    ProductScreen.addControlButton({
        component: Button,
        condition: function () {
            if (field === "axs_rounding") {
                return this.env.pos.config.axs_rounding && this.env.pos.config.axs_rounding_product_id;
            }
            return this.env.pos.config[field];
        },
    });
}

class AxsSignaturePopup extends AbstractAwaitablePopup {
    setup() {
        super.setup();
        this.canvas = useRef("canvas");
        this.state = useState({ name: this.props.name || "", empty: true });
        onMounted(() => {
            this.pad = new SignaturePad(this.canvas.el);
            this.canvas.el.addEventListener("pointerup", () => (this.state.empty = this.pad.empty));
        });
        onWillUnmount(() => this.pad && this.pad.destroy());
    }
    clear() {
        this.pad.clear();
        this.state.empty = true;
    }
    async confirm() {
        if (this.pad.empty) {
            return;
        }
        return super.confirm();
    }
    async getPayload() {
        return { signature: this.pad.toBase64(), name: this.state.name.trim() };
    }
}
AxsSignaturePopup.template = "axs_pos_retail.SignaturePopup";
AxsSignaturePopup.defaultProps = { confirmText: _t("Save Signature"), cancelText: _t("Cancel"), name: "" };
Registries.Component.add(AxsSignaturePopup);

const AxsRetailProductScreen = (ProductScreen) =>
    class extends ProductScreen {
        async _barcodeProductAction(code) {
            const product = this.env.pos.axsProductOfBarcode(code.base_code || code.code);
            if (product) {
                this.env.pos.get_order().add_product(product, {});
                return;
            }
            return super._barcodeProductAction(...arguments);
        }
        async _onClickPay() {
            if (!(await this.env.pos.axsCheckBeforePayment(this.env.pos.get_order()))) {
                return;
            }
            return super._onClickPay(...arguments);
        }
    };
Registries.Component.extend(ProductScreen, AxsRetailProductScreen);

const AxsRetailPaymentScreen = (PaymentScreen) =>
    class extends PaymentScreen {
        async _isOrderValid(isForceValidate) {
            const order = this.currentOrder;
            const config = this.env.pos.config;
            if (config.axs_signature && config.axs_signature_required && order.is_to_invoice() && !order.axs_signature) {
                this.env.pos.axsAlert(_t("Signature needed"), _t("Invoiced orders need the signature of the customer."));
                return false;
            }
            return super._isOrderValid(...arguments);
        }
    };
Registries.Component.extend(PaymentScreen, AxsRetailPaymentScreen);

const AxsRetailReceiptScreen = (ReceiptScreen) =>
    class extends ReceiptScreen {
        async axsSendWhatsapp() {
            const order = this.currentOrder;
            const partner = order.get_partner();
            let phone = (partner && (partner.mobile || partner.phone)) || "";
            if (!phone) {
                phone = await this.env.pos.axsPopup("TextInputPopup", {
                    title: _t("WhatsApp number"),
                    placeholder: _t("International format, for example +971501234567"),
                });
                if (!phone) {
                    return;
                }
            }
            const text = fillMessage(this.env.pos.config.axs_whatsapp_message, {
                customer: (partner && partner.name) || _t("customer"),
                company: this.env.pos.company.name,
                order: order.name,
                total: this.env.pos.format_currency(order.get_total_with_tax()),
            });
            window.open(whatsappUrl(phone, text), "_blank", "noopener");
        }
    };
Registries.Component.extend(ReceiptScreen, AxsRetailReceiptScreen);

const AxsRetailTicketScreen = (TicketScreen) =>
    class extends TicketScreen {
        async _onDoRefund() {
            if (this.env.pos.config.axs_approve_refund && !(await this.env.pos.axsAskManager(_t("Refund")))) {
                return;
            }
            return super._onDoRefund(...arguments);
        }
    };
Registries.Component.extend(TicketScreen, AxsRetailTicketScreen);
