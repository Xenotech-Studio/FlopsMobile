import React, { useState } from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { useAppTheme } from '../context/ThemeContext';
import { useImageViewer } from '../components/imageViewer';
import type { UserMessageImage } from './userMessageMedia';

function ImageCard({
  image,
  onPress,
  compactCount,
  compactSize,
}: {
  image: UserMessageImage;
  onPress: () => void;
  compactCount?: number;
  compactSize?: number;
}) {
  const { colors, isDark } = useAppTheme();
  const [failed, setFailed] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={compactCount && compactCount > 1 ? `查看 ${compactCount} 张图片` : `查看图片 ${image.filename}`}
      onPress={onPress}
      style={[
        styles.card,
        isDark ? styles.cardDark : styles.cardLight,
        // Keep the thumbnail in the touchable area without adding to the row height.
        compactSize !== undefined && [
          styles.compactCard,
          { width: compactSize, height: compactSize, marginVertical: -compactSize / 2 },
        ],
      ]}
    >
      {failed ? (
        <Text style={[styles.error, { color: colors.textMuted }]}>
          {compactCount === undefined ? "图片加载失败" : "!"}
        </Text>
      ) : (
        <Image
          source={{ uri: image.url }}
          style={styles.image}
          resizeMode="cover"
          onError={() => setFailed(true)}
        />
      )}
      {compactCount !== undefined && compactCount > 1 && (
        <Text style={styles.count}>{compactCount > 9 ? "9+" : compactCount}</Text>
      )}
    </Pressable>
  );
}

/** Sibling above the text bubble: transparent page background, right aligned wrapping cards. */
export function UserMessageImages({
  images = [],
  compactRowHeight,
}: {
  images?: UserMessageImage[];
  compactRowHeight?: number;
}) {
  const viewer = useImageViewer();
  if (!images.length) return null;
  if (compactRowHeight !== undefined) {
    // The old image was 20pt inside a 1pt border. Keep half its vertical clearance.
    const size = Math.min(compactRowHeight, (compactRowHeight + 20) / 2 + 2);
    return (
      <ImageCard image={images[0]} compactCount={images.length} compactSize={size}
        onPress={() => viewer.open({ images, index: 0 })} />
    );
  }
  return (
    <View style={styles.container}>
      <View style={styles.row}>
        {images.map((image, index) => (
          <ImageCard
            key={`${image.key}-${image.url}`}
            image={image}
            onPress={() => viewer.open({ images, index })}
          />
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  compactCard: { borderRadius: 3 },
  count: {
    position: 'absolute', right: 0, bottom: 0, paddingHorizontal: 1,
    color: '#fff', backgroundColor: '#000b', fontSize: 8, lineHeight: 9,
  },
  container: {
    maxWidth: 460,
    width: '100%',
    alignSelf: 'flex-end',
    alignItems: 'flex-end',
    gap: 6,
    marginTop: 10,
    marginBottom: 6,
  },
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 8,
  },
  card: {
    width: 92,
    height: 92,
    borderRadius: 12,
    overflow: 'hidden',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardDark: { borderColor: 'rgba(255,255,255,0.1)' },
  cardLight: { borderColor: 'rgba(0,0,0,0.08)' },
  image: { width: '100%', height: '100%' },
  error: { fontSize: 12, textAlign: 'center' },
});
