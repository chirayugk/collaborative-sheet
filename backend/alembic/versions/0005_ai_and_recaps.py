"""Add change-recap tracking and AI usage counters.

Only creates new tables, so it takes no locks on existing sheet data.
"""
from alembic import op
import sqlalchemy as sa

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "sheet_visits",
        sa.Column("sheet_id", sa.String(32), sa.ForeignKey("sheets.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("user_id", sa.String(32), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("seen", sa.JSON(), nullable=True),
        sa.Column("seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("edited_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_table(
        "ai_usage",
        sa.Column("day", sa.Date(), primary_key=True),
        sa.Column("scope", sa.String(32), primary_key=True),
        sa.Column("requests", sa.Integer(), nullable=False, server_default="0"),
    )


def downgrade():
    op.drop_table("ai_usage")
    op.drop_table("sheet_visits")
