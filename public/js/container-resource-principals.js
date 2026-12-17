// Shared by deployment editing, Compose conversion, and the autoscaler.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ContainerResourcePrincipals = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    const tag = 'ciComposeResourcePrincipals';
    const composeField = 'x-oci-resource-principal-disabled';

    function read(tags) {
        if (typeof tags?.[tag] !== 'string') return {};
        try {
            const values = JSON.parse(tags[tag]);
            return values && typeof values === 'object' && !Array.isArray(values) ? values : {};
        } catch (_) { return {}; }
    }

    function value(container, recorded = {}) {
        if (typeof container.isResourcePrincipalDisabled === 'boolean') return container.isResourcePrincipalDisabled;
        const name = container.displayName;
        return Object.hasOwn(recorded, name) && typeof recorded[name] === 'boolean' ? recorded[name] : undefined;
    }

    function withTag(tags, containers, explicit = false) {
        const result = { ...tags };
        if (!explicit && !Object.hasOwn(result, tag) && !containers.some(container => container.isResourcePrincipalDisabled === true)) return result;
        const entries = containers.map(container => [container.displayName, container.isResourcePrincipalDisabled === true]);
        const names = new Set(entries.map(([name]) => name));
        if (names.size !== entries.length || entries.some(([name]) => typeof name !== 'string' || !name.trim()) || names.has(tag)) {
            throw Object.assign(new Error('Resource principal metadata requires unique container names and reserves ciComposeResourcePrincipals'), { statusCode: 400 });
        }
        result[tag] = JSON.stringify(Object.fromEntries(entries));
        validateTags(result);
        return result;
    }

    function validateTags(tags) {
        if (!Object.hasOwn(tags || {}, tag)) return;
        const entries = Object.entries(tags);
        if (entries.length > 10) throw Object.assign(new Error('Resource principal metadata exceeds the OCI limit of 10 free-form tags'), { statusCode: 400 });
        if (entries.some(([key, value]) => key.length > 100 || !/^[\x21-\x7e]+$/.test(key) || key.includes('.') ||
            typeof value !== 'string' || [...value].length > 256)) {
            throw Object.assign(new Error('OCI free-form tag keys must be valid ASCII up to 100 characters and values up to 256 characters'), { statusCode: 400 });
        }
        if (new TextEncoder().encode(JSON.stringify(tags)).length > 5 * 1024) {
            throw Object.assign(new Error('Free-form tags exceed the OCI tag data limit of 5 KB'), { statusCode: 400 });
        }
    }

    function assertReadable(tags, containers) {
        const recorded = read(tags);
        if (containers.some(container => typeof container.isResourcePrincipalDisabled !== 'boolean' && value(container, recorded) === true)) {
            throw Object.assign(new Error('Could not verify a disabled OCI resource principal setting on the source container'), { statusCode: 409 });
        }
    }

    return { tag, composeField, read, value, withTag, validateTags, assertReadable };
}));
