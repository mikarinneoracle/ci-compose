// Shared deployment membership rules for the CI table and API Gateway backends.
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.ProjectInstances = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    function escapeRegExp(value) {
        return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function containerInstanceMatchesProjectName(instance, projectName) {
        const configuredName = (projectName || '').trim();
        if (!configuredName) return false;

        const displayName = (instance.displayName || '').trim();
        if (!displayName) return false;

        const namePattern = new RegExp(`^${escapeRegExp(configuredName)}(?:$|\\s*\\d+$|[-_].+)`, 'i');
        return namePattern.test(displayName);
    }

    function filterContainerInstancesForProject(instances, projectName) {
        const named = instances.filter(instance => containerInstanceMatchesProjectName(instance, projectName));
        // A replica's name need not match the master's project-name pattern. Its
        // immutable group tag links it to the selected project's master (also retired/deleted).
        const groups = new Set(named.filter(instance => ['master', 'retired'].includes(instance.freeformTags?.ciComposeRole))
            .map(instance => instance.freeformTags?.ciComposeGroup).filter(Boolean));
        return instances.filter(instance => instance.freeformTags?.ciComposeRole === 'child'
            ? groups.has(instance.freeformTags?.ciComposeGroup)
            : containerInstanceMatchesProjectName(instance, projectName));
    }

    return { matchesName: containerInstanceMatchesProjectName, filter: filterContainerInstancesForProject };
}));
