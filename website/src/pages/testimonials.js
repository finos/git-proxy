/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import React, { useEffect, useRef, useState } from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import { LinkedInEmbed } from 'react-social-media-embed';
import Slider from 'react-slick';
import 'slick-carousel/slick/slick.css';
import 'slick-carousel/slick/slick-theme.css';
import styles from './homepage.module.css';

const EMBED_HEIGHT = 520;

const sliderSettings = {
  infinite: true,
  speed: 500,
  slidesToShow: 3,
  slidesToScroll: 3,
  swipeToSlide: true,
  dots: true,
  arrows: true,
  responsive: [
    { breakpoint: 1024, settings: { slidesToShow: 2, slidesToScroll: 2 } },
    { breakpoint: 800, settings: { slidesToShow: 1, slidesToScroll: 1 } },
  ],
};

/**
 * Returns a ref and whether the referenced element has come near the viewport.
 * LinkedIn embeds are iframes that load third-party scripts and cookies, so they
 * are only mounted once the section is about to be scrolled into view.
 * @return {[React.RefObject<HTMLDivElement>, boolean]}
 */
function useNearViewport() {
  const ref = useRef(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    if (!('IntersectionObserver' in window)) {
      setNear(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setNear(true);
          observer.disconnect();
        }
      },
      { rootMargin: '300px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return [ref, near];
}

/**
 * Community posts section: a carousel of embedded LinkedIn posts.
 * @return {JSX.Element}
 */
function Testimonials() {
  const { siteConfig } = useDocusaurusContext();
  const posts = siteConfig.customFields.posts.filter((post) => post.platform === 'linkedin');
  const [carouselRef, showCarousel] = useNearViewport();

  return (
    <section className={styles.tinted} aria-labelledby='community-heading'>
      <div className={`${styles.section} ${styles.community}`}>
        <h2 id='community-heading'>From the community</h2>
        <p>Explore posts about GitProxy shared by the community on LinkedIn.</p>
        <div
          ref={carouselRef}
          className={styles.communityCarousel}
          style={{ minHeight: EMBED_HEIGHT }}
        >
          {showCarousel && (
            <Slider {...sliderSettings}>
              {posts.map(({ url }) => (
                <div key={url}>
                  <LinkedInEmbed url={url} width='100%' height={EMBED_HEIGHT} />
                </div>
              ))}
            </Slider>
          )}
        </div>
      </div>
    </section>
  );
}

export default Testimonials;
