import React, { useMemo, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { filenameFromUrl, isSaveableUrl, useImageViewer } from './imageViewer';
import { useAppTheme } from '../context/ThemeContext';

/** Never invent a remote URL for a local path or forward credentials to another origin. */
export function resolveMarkdownImageUri(source: string): string | null {
  const uri = source.trim();
  if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(uri))
    return uri;
  if (
    !/^https?:\/\//i.test(uri) ||
    Array.from(uri).some(c => c.charCodeAt(0) <= 32 || c === '\\')
  )
    return null;
  try {
    const url = new URL(uri);
    return url.hostname && !url.username && !url.password ? uri : null;
  } catch {
    return null;
  }
}

export function AssistantMarkdownImage({
  source,
  alt,
}: {
  source: string;
  alt?: string;
}) {
  const uri = resolveMarkdownImageUri(source);
  // URL identity resets state, ordinary streaming text updates do not.
  return <ImageFrame key={source} uri={uri} alt={alt} />;
}

function ImageFrame({ uri, alt }: { uri: string | null; alt?: string }) {
  const { colors } = useAppTheme();
  const viewer = useImageViewer();
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>(
    'loading',
  );
  const [ratio, setRatio] = useState<number | null>(null);
  const image = useMemo(
    () => ({
      url: uri || '',
      filename: (alt || '').trim() || filenameFromUrl(uri || ''),
    }),
    [uri, alt],
  );
  const label = !uri
    ? '图片引用暂不支持在此设备打开'
    : status === 'failed'
    ? '图片加载失败或无权访问'
    : '图片加载中';
  return (
    <Pressable
      style={[
        styles.frame,
        { backgroundColor: colors.surfaceMuted },
        ratio ? { aspectRatio: ratio } : styles.pendingSize,
      ]}
      accessibilityLabel={status === 'loaded' ? alt || '查看图片' : label}
      disabled={!uri || status !== 'loaded'}
      onPress={() => viewer.open({ images: [image] })}
      onLongPress={
        uri && status === 'loaded' && isSaveableUrl(uri)
          ? () => viewer.openActions(image)
          : undefined
      }
      delayLongPress={380}
    >
      {uri && (
        <Image
          source={{ uri }}
          style={StyleSheet.absoluteFill}
          resizeMode="contain"
          onLoad={event => {
            const { width, height } = event.nativeEvent.source;
            if (
              Number.isFinite(width) &&
              Number.isFinite(height) &&
              width > 0 &&
              height > 0
            )
              setRatio(width / height);
            setStatus('loaded');
          }}
          onError={() => setStatus('failed')}
        />
      )}
      {(!uri || status !== 'loaded') && (
        <View style={styles.placeholder}>
          <Text style={{ color: colors.textMuted }}>{label}</Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pendingSize: { height: 220 },
  frame: { width: '100%', flexShrink: 1, borderRadius: 8, overflow: 'hidden' },
  placeholder: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
  },
});
