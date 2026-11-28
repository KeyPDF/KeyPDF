<?php
declare(strict_types=1);

namespace OCA\KeyPDF\AppInfo;

use OCA\KeyPDF\Listener\LoadFilesScriptsListener;
use OCP\AppFramework\App;
use OCP\AppFramework\Bootstrap\IBootContext;
use OCP\AppFramework\Bootstrap\IBootstrap;
use OCP\AppFramework\Bootstrap\IRegistrationContext;
use OCA\Files\Event\LoadAdditionalScriptsEvent;

class Application extends App implements IBootstrap {
    public const APP_ID = 'keypdf';

    public function __construct() {
        parent::__construct(self::APP_ID);
    }

    public function register(IRegistrationContext $context): void {
        // Inject the "Edit with KeyPDF" file action into the Files app.
        $context->registerEventListener(
            LoadAdditionalScriptsEvent::class,
            LoadFilesScriptsListener::class
        );
    }

    public function boot(IBootContext $context): void {
    }
}
