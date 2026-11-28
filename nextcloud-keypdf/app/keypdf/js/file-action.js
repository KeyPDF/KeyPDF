/* Registers the "Edit with KeyPDF" action on PDF files in the Files list. */
(function () {
    'use strict';

    function buildPath(fileName, context) {
        var dir = context.dir
            || (context.fileList && context.fileList.getCurrentDirectory
                ? context.fileList.getCurrentDirectory() : '/');
        if (dir === '/') { dir = ''; }
        return dir + '/' + fileName;
    }

    function openEditor(fileName, context) {
        var path = buildPath(fileName, context);
        var url = OC.generateUrl('/apps/keypdf/edit') + '?file=' + encodeURIComponent(path);
        window.location.href = url;
    }

    function register() {
        if (!window.OCA || !OCA.Files || !OCA.Files.fileActions) {
            return false;
        }
        OCA.Files.fileActions.registerAction({
            name: 'keypdfEdit',
            displayName: t('keypdf', 'Edit with KeyPDF'),
            mime: 'application/pdf',
            permissions: OC.PERMISSION_UPDATE,
            iconClass: 'icon-rename',
            actionHandler: openEditor
        });
        // Make it the default action when you click a PDF.
        OCA.Files.fileActions.setDefault('application/pdf', 'keypdfEdit');
        return true;
    }

    if (!register()) {
        document.addEventListener('DOMContentLoaded', register);
    }

    // NC 27's new (Vue) Files list doesn't route a filename click through the
    // legacy "default" action, so clicking a PDF just selects it. Intercept the
    // click on a PDF row's name and open the KeyPDF editor instead — this makes
    // "click a PDF → edit it" work without bundling the modern file-actions API.
    document.addEventListener('click', function (e) {
        var nameEl = e.target.closest
            ? e.target.closest('[data-cy-files-list-row-name], .files-list__row-name, a.name')
            : null;
        if (!nameEl) { return; }
        var row = e.target.closest('[data-cy-files-list-row], tr.files-list__row, .files-list__row');
        var name = (row && row.getAttribute && row.getAttribute('data-cy-files-list-row-name'))
            || (nameEl.textContent || '').trim();
        if (!/\.pdf$/i.test(name)) { return; }

        e.preventDefault();
        e.stopPropagation();
        var dir = '/';
        try { dir = new URLSearchParams(window.location.search).get('dir') || '/'; } catch (_) {}
        if (dir === '/') { dir = ''; }
        var path = dir + '/' + name;
        window.location.href = OC.generateUrl('/apps/keypdf/edit') + '?file=' + encodeURIComponent(path);
    }, true);
})();
