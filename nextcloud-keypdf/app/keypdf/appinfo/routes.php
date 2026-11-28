<?php
declare(strict_types=1);

return [
    'routes' => [
        // Full-page editor for a given file path (?file=/path/to.pdf)
        ['name' => 'editor#index', 'url' => '/edit', 'verb' => 'GET'],
        // Read the raw PDF bytes for the current user (?path=/path/to.pdf)
        ['name' => 'file#get', 'url' => '/file', 'verb' => 'GET'],
        // Write edited PDF bytes back to the same path (CSRF-protected)
        ['name' => 'file#put', 'url' => '/file', 'verb' => 'PUT'],
    ],
];
