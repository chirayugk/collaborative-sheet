"""Initial collaboration schema."""
from alembic import op
import sqlalchemy as sa

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("sheets", sa.Column("id", sa.String(32), primary_key=True), sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()))
    op.create_table("sheet_credentials", sa.Column("sheet_id", sa.String(32), sa.ForeignKey("sheets.id", ondelete="CASCADE"), primary_key=True), sa.Column("password_hash", sa.String(512), nullable=False))
    op.create_table("collaborative_updates", sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True), sa.Column("sheet_id", sa.String(32), sa.ForeignKey("sheets.id", ondelete="CASCADE"), nullable=False), sa.Column("data", sa.LargeBinary(), nullable=False), sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()))
    op.create_index("ix_updates_sheet_id_id", "collaborative_updates", ["sheet_id", "id"])
    op.create_table("document_snapshots", sa.Column("sheet_id", sa.String(32), sa.ForeignKey("sheets.id", ondelete="CASCADE"), primary_key=True), sa.Column("data", sa.LargeBinary(), nullable=False), sa.Column("last_update_id", sa.BigInteger(), nullable=False), sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()))


def downgrade():
    op.drop_table("document_snapshots")
    op.drop_index("ix_updates_sheet_id_id", table_name="collaborative_updates")
    op.drop_table("collaborative_updates")
    op.drop_table("sheet_credentials")
    op.drop_table("sheets")
