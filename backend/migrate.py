from .config import Config
from .store import Store

if __name__ == "__main__":
    Store(Config()).migrate()
    print("shop_schema_ready")
