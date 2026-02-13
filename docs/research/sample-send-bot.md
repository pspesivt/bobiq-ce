
// Proxy endpoint for Recall.ai API - prevents CORS issues and hides API key
exports.createRecallBot = onRequest((req, res) => {
  return cors(req, res, async () => {
    try {
      // Only accept POST requests
      if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method not allowed' });
      }

      const { meetingUrl } = req.body;

      if (!meetingUrl) {
        return res.status(400).json({ error: 'Meeting URL is required' });
      }

      // Validate URL format
      try {
        new URL(meetingUrl);
      } catch (error) {
        return res.status(400).json({ error: 'Invalid meeting URL format' });
      }

      // Get API key from environment
      const apiKey = process.env.RECALL_AI_API_KEY || 'REDACTED_API_KEY';
      if (!apiKey) {
        logger.error('RECALL_AI_API_KEY not configured');
        return res.status(500).json({ error: 'Server configuration error' });
      }

      // Make request to Recall.ai API
      const recallResponse = await fetch('https://us-west-2.recall.ai/api/v1/bot/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Token ${apiKey}`
        },
        body: JSON.stringify({
          meeting_url: meetingUrl,
          bot_name: 'Heisenberg',
          recording_config: {
            video_mixed_mp4: {}
          }
        })
      });

      const responseData = await recallResponse.json();

      if (!recallResponse.ok) {
        logger.error('Recall.ai API error:', responseData);
        return res.status(recallResponse.status).json({
          error: responseData.detail || responseData.message || 'Failed to create bot'
        });
      }

      logger.info('Heisenberg bot created successfully:', responseData.id);
      return res.status(200).json(responseData);

    } catch (error) {
      logger.error('Error creating Recall bot:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });