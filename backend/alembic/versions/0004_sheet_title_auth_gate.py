"""Add sheet title; auth is now the access gate."""
from alembic import op
import sqlalchemy as sa

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("sheets", sa.Column("title", sa.String(200), nullable=False, server_default="Untitled sheet"))


def downgrade():
    op.drop_column("sheets", "title")
