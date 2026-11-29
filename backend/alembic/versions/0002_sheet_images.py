"""Add persistent sheet images."""
from alembic import op
import sqlalchemy as sa

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "sheet_images",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("sheet_id", sa.String(32), sa.ForeignKey("sheets.id", ondelete="CASCADE"), nullable=False),
        sa.Column("media_type", sa.String(32), nullable=False),
        sa.Column("data", sa.LargeBinary(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_sheet_images_sheet_id", "sheet_images", ["sheet_id"])


def downgrade():
    op.drop_index("ix_sheet_images_sheet_id", table_name="sheet_images")
    op.drop_table("sheet_images")
