"""Persist categories and preserve existing product assignments."""
from alembic import op
import sqlalchemy as sa
import time
import unicodedata

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("categories",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("name", sa.Text(), nullable=False),
        sa.Column("name_key", sa.Text(), nullable=False, unique=True),
        sa.Column("created_at", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.Integer(), nullable=False),
        sqlite_autoincrement=True)
    connection = op.get_bind()
    now = int(time.time())
    names = {}
    defaults = ["Верхняя одежда", "Зипки, худи, свитшоты, лонгсливы", "Свитеры, джемперы, кардиганы", "Другое"]
    existing = [row[0] for row in connection.execute(sa.text("SELECT DISTINCT category FROM products ORDER BY id"))]
    for original in defaults + existing:
        # Migration owns this normalization so future runtime changes cannot rewrite its history.
        clean = unicodedata.normalize("NFKC", original or "")
        clean = " ".join("".join(character for character in clean if not unicodedata.category(character).startswith("C")).split())[:100] or "Другое"
        key = clean.casefold()
        if key not in names:
            names[key] = clean
            connection.execute(sa.text("INSERT INTO categories(name,name_key,created_at,updated_at) VALUES(:name,:key,:created,:updated)"), {"name": clean, "key": key, "created": now, "updated": now})
        if original in existing:
            connection.execute(sa.text("UPDATE products SET category=:canonical WHERE category=:old"), {"canonical": names[key], "old": original})


def downgrade():
    op.drop_table("categories")
