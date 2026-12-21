"""Run the proxy with uvicorn."""
from __future__ import annotations

import logging

import uvicorn

from .app import create_app
from .config import ProxyConfig


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config = ProxyConfig.from_env()
    uvicorn.run(create_app(config), host=config.host, port=config.port)


if __name__ == "__main__":
    main()

