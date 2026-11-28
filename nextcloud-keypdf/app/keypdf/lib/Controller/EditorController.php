<?php
declare(strict_types=1);

namespace OCA\KeyPDF\Controller;

use OCA\KeyPDF\AppInfo\Application;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IRequest;
use OCP\IURLGenerator;

class EditorController extends Controller {
    /** The KeyPDF API key for this deployment (public identifier, per KeyPDF docs). */
    private const API_KEY = 'kp_live_c0B7OwLG9y4KwYbz04FgbJoX';

    private IURLGenerator $urlGenerator;
    private ?string $userId;

    public function __construct(
        string $appName,
        IRequest $request,
        IURLGenerator $urlGenerator,
        ?string $userId
    ) {
        parent::__construct($appName, $request);
        $this->urlGenerator = $urlGenerator;
        $this->userId = $userId;
    }

    /**
     * Full-page KeyPDF editor for a single file.
     *
     * @NoAdminRequired
     * @NoCSRFRequired
     */
    public function index(string $file): TemplateResponse {
        $name = basename($file);

        $params = [
            'name'     => $name,
            'path'     => $file,
            'apiKey'   => self::API_KEY,
            'fileUrl'  => $this->urlGenerator->linkToRoute(
                Application::APP_ID . '.file.get', ['path' => $file]
            ),
            'saveUrl'  => $this->urlGenerator->linkToRoute(
                Application::APP_ID . '.file.put', ['path' => $file]
            ),
            'filesUrl' => $this->urlGenerator->linkToRoute('files.view.index'),
        ];

        $response = new TemplateResponse(Application::APP_ID, 'editor', $params);

        // Per KeyPDF "Host-page CSP": allow the editor iframe + loader script
        // from keypdf.net and the Firestore license/metering call.
        $csp = new ContentSecurityPolicy();
        $csp->addAllowedFrameDomain('https://keypdf.net');
        $csp->addAllowedScriptDomain('https://keypdf.net');
        $csp->addAllowedConnectDomain('https://firestore.googleapis.com');
        $response->setContentSecurityPolicy($csp);

        return $response;
    }
}
