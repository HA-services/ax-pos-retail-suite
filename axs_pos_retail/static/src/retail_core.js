/** @odoo-module */
/**
 * POS Retail Suite: logic shared by every Odoo version. Nothing in this file touches the point of sale
 * models directly: each version passes plain values in and applies the result itself.
 */

export const STORAGE_NIGHT = "axs_pos_retail.night";
export const STORAGE_LIST = "axs_pos_retail.list";

export const EMPTY_RETAIL_DATA = {
    sets: [],
    notes: [],
    min_prices: {},
    suggestions: {},
    barcodes: {},
    weights: {},
    volumes: {},
    partner_limits: {},
    journals: [],
    has_pin: false,
    weight_uom: "kg",
    volume_uom: "m³",
};

/** Read a boolean preference of this device; storage can be missing or blocked. */
export function readFlag(key) {
    try {
        return window.localStorage.getItem(key) === "1";
    } catch {
        return false;
    }
}

export function writeFlag(key, value) {
    try {
        window.localStorage.setItem(key, value ? "1" : "0");
    } catch {
        // private browsing: the choice lasts until the page is reloaded
    }
}

/** Show or hide a display mode on the whole point of sale. */
export function applyBodyClass(name, enabled) {
    document.body.classList.toggle(name, Boolean(enabled));
}

/**
 * Amount of the rounding line that brings ``total`` to a multiple of ``step``.
 * Positive amounts are charged, negative amounts are given back.
 */
export function roundingDelta(total, step, method = "down") {
    if (!(step > 0) || !Number.isFinite(total)) {
        return 0;
    }
    const units = total / step;
    // ignore floating point noise such as 9.999999999
    const near = Math.round(units);
    const exact = Math.abs(units - near) < 1e-9;
    let target;
    if (exact) {
        target = near * step;
    } else if (method === "up") {
        target = Math.ceil(units) * step;
    } else if (method === "nearest") {
        target = near * step;
    } else {
        target = Math.floor(units) * step;
    }
    return Math.round((target - total) * 1e6) / 1e6;
}

/** Totals of weight and volume of ``lines`` (``[{productId, qty}]``). */
export function weightVolume(lines, data) {
    let weight = 0;
    let volume = 0;
    for (const { productId, qty } of lines) {
        weight += (data.weights[productId] || 0) * qty;
        volume += (data.volumes[productId] || 0) * qty;
    }
    return { weight: Math.round(weight * 1000) / 1000, volume: Math.round(volume * 10000) / 10000 };
}

/**
 * Problems an order has with the limits: unit prices below the minimum and a discount above the limit of the
 * customer.
 *
 * @param {Object} params
 * @param {Array} params.lines ``[{productId, name, unitPrice, qty, discount, listPrice, isReduction}]``.
 *      ``unitPrice`` is the price before the line discount, ``listPrice`` the price before any change, and
 *      ``isReduction`` marks discount and coupon lines.
 * @param {Object} params.minPrices ``{productId: minimum}``
 * @param {Number} params.partnerLimit highest discount of the customer in percent, 0 for no limit
 * @param {Function} params.format formats an amount
 * @returns {{prices: string[], discount: string|null}}
 */
export function limitProblems({ lines, minPrices, partnerLimit, format }) {
    const prices = [];
    for (const line of lines) {
        if (line.isReduction || line.qty <= 0) {
            continue;
        }
        const minimum = minPrices[line.productId];
        const netPrice = line.unitPrice * (1 - (line.discount || 0) / 100);
        if (minimum && netPrice < minimum - 0.000001) {
            prices.push(`${line.name}: ${format(netPrice)} (minimum ${format(minimum)})`);
        }
    }
    let discount = null;
    if (partnerLimit > 0) {
        let gross = 0;
        let net = 0;
        for (const line of lines) {
            if (line.qty <= 0) {
                continue;
            }
            if (line.isReduction) {
                net += line.unitPrice * line.qty;
                continue;
            }
            const reference = Math.max(line.listPrice || 0, line.unitPrice);
            gross += reference * line.qty;
            net += line.unitPrice * (1 - (line.discount || 0) / 100) * line.qty;
        }
        const given = gross > 0 ? ((gross - net) / gross) * 100 : 0;
        if (given > partnerLimit + 0.005) {
            discount = `${Math.round(given * 100) / 100}% (limit ${partnerLimit}%)`;
        }
    }
    return { prices, discount };
}

/** Discount percentage that takes ``amount`` off a line worth ``lineTotal`` before discount. */
export function fixedToPercent(amount, lineTotal) {
    if (!(lineTotal > 0) || !(amount > 0)) {
        return 0;
    }
    return Math.min(100, (amount / lineTotal) * 100);
}

/** Message of the WhatsApp button, with {customer}, {company}, {order} and {total} replaced. */
export function fillMessage(template, values) {
    return (template || "").replace(/\{(\w+)\}/g, (match, key) =>
        key in values && values[key] !== undefined && values[key] !== null ? String(values[key]) : match
    );
}

/** Link that opens WhatsApp with ``text``; the phone keeps digits only (international format expected). */
export function whatsappUrl(phone, text) {
    const digits = (phone || "").replace(/[^\d]/g, "").replace(/^00/, "");
    return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

/** Keyboard shortcuts of the product screen. */
export const SHORTCUTS = [
    { key: "F2", action: "customer", label: "Choose the customer" },
    { key: "F3", action: "search", label: "Search products" },
    { key: "F4", action: "lineDiscount", label: "Line discount" },
    { key: "F6", action: "note", label: "Order note" },
    { key: "F7", action: "sets", label: "Product sets" },
    { key: "F8", action: "round", label: "Round the total" },
    { key: "F9", action: "pay", label: "Payment" },
    { key: "F10", action: "newOrder", label: "New order" },
    { key: "Shift+Delete", action: "clear", label: "Clear the cart" },
    { key: "F1", action: "help", label: "Show the shortcuts" },
];

/** Name of a keyboard event in the form used by SHORTCUTS. */
export function shortcutOf(event) {
    const key = event.key === "Del" ? "Delete" : event.key;
    return event.shiftKey && key === "Delete" ? "Shift+Delete" : key;
}

/** True when the cashier is typing in a field, where shortcuts must not fire. */
export function isTyping(event) {
    const target = event.target;
    return Boolean(
        target &&
            (target.isContentEditable ||
                ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))
    );
}

/** True while a dialog or popup is open over the point of sale. */
export function dialogOpen() {
    return Boolean(document.querySelector(".modal.show, .modal-dialog, .popup, .o_dialog"));
}

/**
 * Drawing surface for signatures on a canvas, with mouse, pen and touch.
 * Call ``destroy`` when the canvas is removed.
 */
export class SignaturePad {
    constructor(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.drawing = false;
        this.empty = true;
        this._down = this._down.bind(this);
        this._move = this._move.bind(this);
        this._up = this._up.bind(this);
        canvas.addEventListener("pointerdown", this._down);
        canvas.addEventListener("pointermove", this._move);
        window.addEventListener("pointerup", this._up);
        canvas.style.touchAction = "none";
        this.clear();
    }
    _point(event) {
        const rect = this.canvas.getBoundingClientRect();
        return {
            x: ((event.clientX - rect.left) * this.canvas.width) / rect.width,
            y: ((event.clientY - rect.top) * this.canvas.height) / rect.height,
        };
    }
    _down(event) {
        event.preventDefault();
        this.drawing = true;
        const { x, y } = this._point(event);
        this.ctx.beginPath();
        this.ctx.moveTo(x, y);
    }
    _move(event) {
        if (!this.drawing) {
            return;
        }
        const { x, y } = this._point(event);
        this.ctx.lineTo(x, y);
        this.ctx.stroke();
        this.empty = false;
    }
    _up() {
        this.drawing = false;
    }
    clear() {
        const { ctx, canvas } = this;
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = "#111827";
        ctx.lineWidth = 2.5;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        this.empty = true;
    }
    /** PNG image as base64, without the data URL prefix. */
    toBase64() {
        return this.canvas.toDataURL("image/png").split(",")[1];
    }
    destroy() {
        this.canvas.removeEventListener("pointerdown", this._down);
        this.canvas.removeEventListener("pointermove", this._move);
        window.removeEventListener("pointerup", this._up);
    }
}
