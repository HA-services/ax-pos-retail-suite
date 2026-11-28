/** @odoo-module */
import { onMounted, onWillUnmount, useRef, useState } from "@odoo/owl";
import { AbstractAwaitablePopup } from "@point_of_sale/app/popup/abstract_awaitable_popup";
import { SignaturePad } from "@axs_pos_retail/retail_core";

export class AxsSignaturePopup extends AbstractAwaitablePopup {
    static template = "axs_pos_retail.SignaturePopup";
    static defaultProps = { confirmKey: false, cancelKey: "Escape", name: "" };

    setup() {
        super.setup();
        this.canvas = useRef("canvas");
        this.state = useState({ name: this.props.name || "", empty: true });
        onMounted(() => {
            this.pad = new SignaturePad(this.canvas.el);
            this.canvas.el.addEventListener("pointerup", () => (this.state.empty = this.pad.empty));
        });
        onWillUnmount(() => this.pad?.destroy());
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
