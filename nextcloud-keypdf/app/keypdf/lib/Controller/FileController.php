<?php
declare(strict_types=1);

namespace OCA\KeyPDF\Controller;

use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\DataDownloadResponse;
use OCP\AppFramework\Http\DataResponse;
use OCP\Files\File;
use OCP\Files\IRootFolder;
use OCP\Files\NotFoundException;
use OCP\IRequest;

class FileController extends Controller {
    private IRootFolder $rootFolder;
    private ?string $userId;

    public function __construct(
        string $appName,
        IRequest $request,
        IRootFolder $rootFolder,
        ?string $userId
    ) {
        parent::__construct($appName, $request);
        $this->rootFolder = $rootFolder;
        $this->userId = $userId;
    }

    /**
     * Stream the raw PDF bytes of a file the current user can read.
     * Same-origin GET, so no CSRF token is required.
     *
     * @NoAdminRequired
     * @NoCSRFRequired
     */
    public function get(string $path) {
        $node = $this->resolve($path);
        if (!$node instanceof File) {
            return new DataResponse(['error' => 'not_found'], Http::STATUS_NOT_FOUND);
        }
        return new DataDownloadResponse(
            $node->getContent(),
            $node->getName(),
            $node->getMimeType() ?: 'application/pdf'
        );
    }

    /**
     * Overwrite the file in place with the edited PDF bytes from KeyPDF.
     * CSRF-protected: the editor page sends the requesttoken header.
     *
     * @NoAdminRequired
     */
    public function put(string $path) {
        $node = $this->resolve($path);
        if (!$node instanceof File) {
            return new DataResponse(['error' => 'not_found'], Http::STATUS_NOT_FOUND);
        }
        if (!$node->isUpdateable()) {
            return new DataResponse(['error' => 'read_only'], Http::STATUS_FORBIDDEN);
        }
        // IRequest::getContent() is protected; read the raw PUT body directly.
        $bytes = file_get_contents('php://input');
        if ($bytes === '' || $bytes === false) {
            return new DataResponse(['error' => 'empty_body'], Http::STATUS_BAD_REQUEST);
        }
        $node->putContent($bytes);
        return new DataResponse([
            'ok'   => true,
            'size' => strlen($bytes),
            'mtime'=> $node->getMTime(),
        ]);
    }

    private function resolve(string $path): ?File {
        if ($this->userId === null) {
            return null;
        }
        try {
            $userFolder = $this->rootFolder->getUserFolder($this->userId);
            $node = $userFolder->get($path);
        } catch (NotFoundException $e) {
            return null;
        }
        return $node instanceof File ? $node : null;
    }
}
