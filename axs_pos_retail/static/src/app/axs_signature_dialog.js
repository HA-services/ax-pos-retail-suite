/** @odoo-module */
import { Component, onMounted, onWillUnmount, useRef, useState } from "@odoo/owl";
import { Dialog } from "@web/core/dialog/dialog";
import { SignaturePad } from "@axs_pos_retail/retail_core";

export class AxsSignatureDialog extends Component {
    static template = "axs_pos_retail.SignatureDialog";
    static components = { Dialog };
    static props = {
        title: String,
        name: { type: String, optional: true },
        getPayload: Function,
        close: Function,
    };

    setup() {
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
    confirm() {
        if (this.pad.empty) {
            return;
        }
        this.props.getPayload({ signature: this.pad.toBase64(), name: this.state.name.trim() });
        this.props.close();
    }
}
