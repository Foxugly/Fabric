from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('agents', '0003_agent_active_channel'),
    ]

    operations = [
        migrations.AddField(
            model_name='agent',
            name='disconnected_at',
            field=models.DateTimeField(blank=True, editable=False, null=True),
        ),
    ]
