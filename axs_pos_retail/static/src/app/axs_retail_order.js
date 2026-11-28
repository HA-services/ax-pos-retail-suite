/** @odoo-module */
import { _t } from "@web/core/l10n/translation";
import { patch } from "@web/core/utils/patch";
import { Order, Orderline } from "@point_of_sale/app/store/models";
import { weightVolume } from "@axs_pos_retail/retail_core";

const ORDER_FIELDS = ["axs_note", "axs_signature", "axs_signed_by", "axs_approval_log"];

patch(Orderline.prototype, {
    getDisplayData() {
        const data = super.getDisplayData(...arguments);
        const code = this.get_product()?.default_code;
        if (this.pos.config.axs_show_code && code && !String(data.productName).startsWith(`[${code}]`)) {
            data.productName = `[${code}] ${data.productName}`;
        }
        return data;
    },
});

patch(Order.prototype, {
    init_from_JSON(json) {
        super.init_from_JSON(...arguments);
        for (const name of ORDER_FIELDS) {
            this[name] = json[name] || "";
        }
    },
    export_as_JSON() {
        const json = super.export_as_JSON(...arguments);
        for (const name of ORDER_FIELDS) {
            json[name] = this[name] || false;
        }
        return json;
    },
    async add_product(product, options = {}) {
        const line = await super.add_product(...arguments);
        const pos = this.pos;
        if (
            pos.config.axs_suggestions &&
            !pos.axsSkipSuggestions &&
            !(options?.quantity < 0) &&
            pos.axsRetail?.suggestions?.[product.id]
        ) {
            await pos.axsSuggest(this, product);
        }
        return line;
    },
    async pay() {
        if (!(await this.pos.axsCheckBeforePayment(this))) {
            return;
        }
        return super.pay(...arguments);
    },
    axsWeightVolume() {
        const retail = this.pos.axsRetail;
        if (!retail) {
            return { weight: 0, volume: 0 };
        }
        return weightVolume(
            [...this.get_orderlines()].map((line) => ({ productId: line.get_product().id, qty: line.get_quantity() })),
            retail
        );
    },
    axsRetailReceipt() {
        const config = this.pos.config;
        const retail = this.pos.axsRetail;
        const data = {
            note: this.axs_note || "",
            signature:
                config.axs_signature && config.axs_signature_receipt && this.axs_signature
                    ? `data:image/png;base64,${this.axs_signature}`
                    : "",
            signedBy: this.axs_signed_by || "",
            weight: "",
            volume: "",
            labelNote: _t("Note"),
            labelSigned: _t("Signed by"),
            labelWeight: _t("Total weight"),
            labelVolume: _t("Total volume"),
        };
        if (retail && (config.axs_show_weight || config.axs_show_volume)) {
            const totals = this.axsWeightVolume();
            if (config.axs_show_weight && totals.weight) {
                data.weight = `${totals.weight} ${retail.weight_uom}`;
            }
            if (config.axs_show_volume && totals.volume) {
                data.volume = `${totals.volume} ${retail.volume_uom}`;
            }
        }
        return data;
    },
    /** The rounding line is not an item sold. */
    axsReceiptData() {
        const data = super.axsReceiptData(...arguments);
        const rounding = this.pos.axsConfigId("axs_rounding_product_id");
        if (rounding) {
            const qty = [...this.get_orderlines()]
                .filter((line) => line.get_product().id === rounding)
                .reduce((sum, line) => sum + line.get_quantity(), 0);
            if (qty) {
                data.itemCount -= qty;
                data.itemCountLabel = String(Math.round(data.itemCount * 1000) / 1000);
            }
        }
        return data;
    },
    export_for_printing() {
        const data = super.export_for_printing(...arguments);
        data.axsRetail = this.axsRetailReceipt();
        return data;
    },
});
