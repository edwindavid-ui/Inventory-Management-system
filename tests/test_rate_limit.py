import asyncio

from rate_limit import enforce_rate_limit


def test_local_rate_limit_allows_configured_requests_then_blocks(monkeypatch):
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("APP_ENV", "development")

    async def run():
        key = "test:local-rate-limit"
        assert (await enforce_rate_limit(key, limit=2, window_seconds=60))[0] is True
        assert (await enforce_rate_limit(key, limit=2, window_seconds=60))[0] is True
        allowed, retry_after = await enforce_rate_limit(key, limit=2, window_seconds=60)
        assert allowed is False
        assert retry_after >= 1

    asyncio.run(run())


def test_production_rate_limit_fails_closed_without_redis(monkeypatch):
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("APP_ENV", "production")

    async def run():
        allowed, retry_after = await enforce_rate_limit(
            "test:production-rate-limit",
            limit=10,
            window_seconds=60,
        )
        assert allowed is False
        assert retry_after == 60

    asyncio.run(run())
