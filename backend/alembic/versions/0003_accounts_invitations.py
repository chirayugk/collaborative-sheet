"""Add Google accounts, memberships, and invitations."""
from alembic import op
import sqlalchemy as sa

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "users",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("google_sub", sa.String(255), nullable=False),
        sa.Column("email", sa.String(320), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("picture", sa.String(2048), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_users_google_sub", "users", ["google_sub"], unique=True)
    op.create_index("ix_users_email", "users", ["email"], unique=True)
    op.add_column("sheets", sa.Column("owner_id", sa.String(32), nullable=True))
    op.create_foreign_key("fk_sheets_owner_id_users", "sheets", "users", ["owner_id"], ["id"], ondelete="SET NULL")
    op.create_index("ix_sheets_owner_id", "sheets", ["owner_id"])
    op.create_table(
        "sheet_memberships",
        sa.Column("sheet_id", sa.String(32), sa.ForeignKey("sheets.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("user_id", sa.String(32), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("role", sa.String(16), nullable=False, server_default="editor"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_memberships_user_id", "sheet_memberships", ["user_id"])
    op.create_table(
        "sheet_invitations",
        sa.Column("id", sa.String(32), primary_key=True),
        sa.Column("sheet_id", sa.String(32), sa.ForeignKey("sheets.id", ondelete="CASCADE"), nullable=False),
        sa.Column("email", sa.String(320), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=False, unique=True),
        sa.Column("invited_by", sa.String(32), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("accepted", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_sheet_invitations_sheet_id", "sheet_invitations", ["sheet_id"])
    op.create_index("ix_sheet_invitations_email", "sheet_invitations", ["email"])


def downgrade():
    op.drop_index("ix_sheet_invitations_email", table_name="sheet_invitations")
    op.drop_index("ix_sheet_invitations_sheet_id", table_name="sheet_invitations")
    op.drop_table("sheet_invitations")
    op.drop_index("ix_memberships_user_id", table_name="sheet_memberships")
    op.drop_table("sheet_memberships")
    op.drop_index("ix_sheets_owner_id", table_name="sheets")
    op.drop_constraint("fk_sheets_owner_id_users", "sheets", type_="foreignkey")
    op.drop_column("sheets", "owner_id")
    op.drop_index("ix_users_email", table_name="users")
    op.drop_index("ix_users_google_sub", table_name="users")
    op.drop_table("users")
