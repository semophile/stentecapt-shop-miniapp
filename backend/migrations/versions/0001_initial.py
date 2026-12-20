"""Initial standalone shop schema."""
from alembic import op
from backend.schema import SCHEMA

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    for statement in SCHEMA.split(";"):
        if statement.strip():
            op.execute(statement)


def downgrade():
    for table in ("import_groups", "bot_updates", "admin_messages", "outbox", "settings", "orders", "products"):
        op.drop_table(table)
