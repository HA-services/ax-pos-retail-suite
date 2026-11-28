/** @odoo-module */
import { Component, onMounted, onWillUnmount, proxy, signal, t, useProps } from "@odoo/owl";
import { Dialog } from "@web/core/dialog/dialog";
import { SignaturePad } from "@axs_pos_retail/retail_core";

export class AxsSignatureDialog extends Component {
    static template = "axs_pos_retail.SignatureDialog";
    static components = { Dialog };
    props = useProps({
        title: t.string(),
        name: t.string().optional(""),
        getPayload: t.function(),
        close: t.function(),
    });
    canvas = signal.ref();

    setup() {
        this.state = proxy({ name: this.props.name || "", empty: true });
        onMounted(() => {
            const canvas = this.canvas();
            this.pad = new SignaturePad(canvas);
            canvas.addEventListener("pointerup", () => (this.state.empty = this.pad.empty));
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
