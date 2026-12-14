<?php

namespace App\Support;

use App\Contracts\RepositoryQuery as RepositoryQueryContract;
use Illuminate\Contracts\Database\Query\Builder;
use Illuminate\Support\Collection;
use Laravel\Scout\Builder as ScoutBuilder;

class RepositoryQuery extends RepositoryQueryBase implements RepositoryQueryContract
{
    // Patched from the upstream image (Nov 2024): queryable() memoises its
    // builder on a singleton repository and RoadRunner workers outlive
    // requests, so where clauses accumulate across requests and later
    // queries return wrong results or 500. Always start from a fresh
    // builder. Mounted over the vendored class in docker-compose.yml.
    public function filter(Collection $params): Builder|ScoutBuilder
    {
        return $this->queryable(true)->filter($params);
    }

    public function search(string $keywords, ?\Closure $callback = null): ScoutBuilder
    {
        return $this->searchable($keywords, $callback, true);
    }

    public function where(string $key, mixed $value): Builder
    {
        return $this->queryable(true)->where($key, $value);
    }
}
