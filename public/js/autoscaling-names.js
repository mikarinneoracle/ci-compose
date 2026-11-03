(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.AutoscalingNames = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    function backendSetName(name) {
        return String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
            .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'backend';
    }
    return { backendSetName };
}));
