<?php
declare(strict_types=1);

namespace OCA\KeyPDF\Listener;

use OCA\KeyPDF\AppInfo\Application;
use OCP\EventDispatcher\Event;
use OCP\EventDispatcher\IEventListener;
use OCP\Util;

/**
 * Loads the client script that registers the "Edit with KeyPDF" action
 * on the Files list for PDF files.
 *
 * @template-implements IEventListener<Event>
 */
class LoadFilesScriptsListener implements IEventListener {
    public function handle(Event $event): void {
        Util::addScript(Application::APP_ID, 'file-action');
    }
}
