<?php
/** @var array $_ */
/** @var \OCP\IL10N $l */

use OCA\KeyPDF\AppInfo\Application;

script(Application::APP_ID, 'editor');
style(Application::APP_ID, 'editor');

// KeyPDF editor configuration (see KeyPDF API docs → Configuration).
$config = [
    'download'    => false,                    // Save hands us a Blob instead of downloading
    'features'    => ['edit', 'annotate', 'redact', 'forms', 'pages', 'protect'],
    'permissions' => ['open' => false],        // host controls which file is loaded
    'branding'    => false,
    'brandName'   => 'Nextcloud',
];
?>
<div id="keypdf-app"
     data-name="<?php p($_['name']); ?>"
     data-file-url="<?php p($_['fileUrl']); ?>"
     data-save-url="<?php p($_['saveUrl']); ?>"
     data-files-url="<?php p($_['filesUrl']); ?>">

    <div class="kp-topbar">
        <a class="kp-back" href="<?php p($_['filesUrl']); ?>">&larr; <?php p($l->t('Files')); ?></a>
        <span class="kp-file"><?php p($_['name']); ?></span>
        <button id="kp-save" class="kp-save-btn" type="button" disabled><?php p($l->t('Save to Nextcloud')); ?></button>
        <span id="kp-status" class="kp-status"><?php p($l->t('Starting editor…')); ?></span>
    </div>

    <keypdf-editor id="ed"
        api-key="<?php p($_['apiKey']); ?>"
        config='<?php p(json_encode($config)); ?>'>
    </keypdf-editor>
</div>

<!-- KeyPDF CDN loader (Option 1 in the docs). Allowed by this page's CSP. -->
<script type="module" src="https://keypdf.net/embed/keypdf-embed.js"></script>
